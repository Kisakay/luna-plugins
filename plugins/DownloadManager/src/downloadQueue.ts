import { Tracer } from "@luna/core";
import { Album, ContextMenu, MediaItem, Playlist, safeInterval, type MediaCollection } from "@luna/lib";
import { t } from "./i18n";
import { showWin10MsgBox } from "win10ml";

import { formatError, getDownloadFolder, getDownloadPath, getFileName, joinPath, parentDir, stage } from "./helpers";
import { isDownloaded, markDownloaded } from "./downloadHistory";
import { ensureDir, fileExists } from "./fs.native";
import { saveMetaForTrack } from "./trackMeta";
import { unloads } from "./index.safe";
import { DEFAULT_ACCENT, isValidAccent, settings } from "./Settings";
import { FavoriteTracks } from "./favoriteTracks";
import { MixCollection } from "./mixCollection";
import { saveLyricsForTrack } from "./trackLyrics";
import {
	downloadState,
	setBannerCurrent,
	setBannerDone,
	setBannerFileProgress,
	setBannerStatus,
	setBannerTotal,
} from "./downloadBanner";

export type CtxButton = ReturnType<typeof ContextMenu.addButton>;
export type JobStatus = "queued" | "active" | "done" | "stopped";
export type JobKind = "favorites" | "collection";

export type QueueJob = {
	id: number;
	kind: JobKind;
	title: string;
	total: number;
	done: number;
	succeeded: number;
	failed: number;
	skipped: number;
	status: JobStatus;
	collection: MediaCollection;
	uiButton?: CtxButton;
	/** Dossier de destination spécifique au job (sinon dossier par défaut). */
	folderOverride?: string;
	/** Tracks en cours de traitement par les workers (clé unique -> détail). */
	current: Map<string, ActiveTrack>;
	/** Ligne dépliée dans la fenêtre (voir les tracks en cours). */
	tracksOpen?: boolean;
};

export type ActiveTrack = {
	key: string;
	label: string;
	cover?: string;
	downloaded?: number;
	total?: number;
};

const { trace } = Tracer("[DownloadManager][Queue]");

// Workers concurrents par job. Note : le core Luna sérialise le fetch des flux
// audio côté natif (Semaphore 1) ; le gain vient de la parallélisation de tout
// le reste : RealMAX, tags/MusicBrainz, playbackInfo, filenames et lyrics.
const MAX_CONCURRENT = 5;

// Résolution d'un item : 3 tentatives, car Tidal répond parfois
// TIMEOUT sous la rafale (interceptActionResp.TIMEOUT sur LOAD_SINGLE_MEDIA_ITEM).
const RESOLVE_RETRIES = 3;
const RESOLVE_BACKOFF_MS = [1000, 2000, 4000];

const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

// Le core Luna sérialise le fetch des flux audio côté natif (Semaphore 1),
// mais des appels `download()` concurrents se marchent dessus : le flux d'une
// track peut atterrir dans le fichier d'une autre (bon nom, bons tags/lyrics
// mais mauvais audio). On sérialise donc l'écriture fichier ; tout le reste
// (RealMAX, tags, filenames, lyrics) reste parallèle.
let downloadSlot: Promise<void> = Promise.resolve();

async function withDownloadSlot<T>(fn: () => Promise<T>): Promise<T> {
	const prev = downloadSlot;
	let release!: () => void;
	downloadSlot = new Promise<void>((res) => (release = res));
	await prev;
	try {
		return await fn();
	} finally {
		release();
	}
}

/**
 * Réserve un nom de fichier unique dans le job (appel synchrone : pas
 * d'entrelacement entre workers). Deux tracks d'une même playlist mappées
 * vers le même `{artist} - {title}` obtiennent " (2)", " (3)"... au lieu
 * de s'écraser l'une l'autre sur disque.
 */
function claimUniqueFileName(used: Set<string>, baseFolder: string, fileName: string): string {
	const keyOf = (name: string) => `${baseFolder}\n${name}`;
	if (!used.has(keyOf(fileName))) {
		used.add(keyOf(fileName));
		return fileName;
	}
	const slash = fileName.lastIndexOf("/");
	const dir = slash >= 0 ? fileName.slice(0, slash + 1) : "";
	const file = slash >= 0 ? fileName.slice(slash + 1) : fileName;
	const dot = file.lastIndexOf(".");
	const stem = dot > 0 ? file.slice(0, dot) : file;
	const ext = dot > 0 ? file.slice(dot) : "";
	let n = 2;
	let candidate = `${dir}${stem} (${n})${ext}`;
	while (used.has(keyOf(candidate))) {
		n++;
		candidate = `${dir}${stem} (${n})${ext}`;
	}
	used.add(keyOf(candidate));
	return candidate;
}

/** Un seul popup d'erreur dossier par job, jamais un par track. */
function warnFolderOnce(job: QueueJob, folder: string, shown: { value: boolean }): void {
	if (shown.value) return;
	shown.value = true;
	setBannerStatus(`Folder unavailable: ${folder} (${job.title})`);
	try {
		const accent = isValidAccent(settings.accent) ? settings.accent : DEFAULT_ACCENT;
		void showWin10MsgBox({
			title: t("job.noFolderT"),
			text: t("job.noFolder", { folder }),
			icon: "warning",
			buttons: [{ id: "ok", label: t("mb.ok"), isDefault: true }],
			theme: settings.winTheme,
			accent,
		});
	} catch (err) {
		trace.msg.warn.withContext("Cannot show folder warning")(err);
	}
}

type FromIdParams = Parameters<typeof MediaItem.fromId>;
type RawRef = { id: NonNullable<FromIdParams[0]>; type: NonNullable<FromIdParams[1]> };

/** Entrée de queue : soit un item résolu, soit un échec comptabilisé (jamais de throw). */
export type QueueEntry = { item: MediaItem } | { failed: true; label: string };

/**
 * Références brutes des tracks d'une collection, pour les résoudre une par
 * une avec retry (au lieu du générateur luna qui MEURT au premier throw et
 * faisait avorter toute la fin de la queue en silence).
 * Retourne null si les refs sont inaccessibles -> repli sur le générateur d'origine.
 */
async function rawRefs(collection: MediaCollection): Promise<RawRef[] | null> {
	try {
		if (collection instanceof FavoriteTracks) {
			return FavoriteTracks.ids().map((id) => ({ id, type: "track" as const }));
		}
		if (collection instanceof MixCollection) {
			return await collection.rawRefs();
		}
		const maybe = collection as unknown as {
			tMediaItems?: () => Promise<Array<{ item?: { id?: RawRef["id"] }; type?: RawRef["type"] } | undefined> | undefined>;
		};
		if (typeof maybe.tMediaItems === "function") {
			const arr = await maybe.tMediaItems();
			if (Array.isArray(arr)) {
				return arr
					.filter((e) => e?.item?.id !== undefined)
					.map((e) => ({ id: e!.item!.id!, type: e!.type ?? "track" }));
			}
		}
	} catch (err) {
		trace.msg.warn.withContext("Cannot list collection refs, legacy generator fallback")(err);
	}
	return null;
}

/** Résout chaque ref avec retry ; un échec persistant devient une entrée {failed} (skip compté). */
async function* resolveEntries(refs: RawRef[]): AsyncGenerator<QueueEntry, unknown, unknown> {
	for (const ref of refs) {
		if (downloadState.cancel) return;
		let item: MediaItem | undefined;
		for (let attempt = 0; attempt < RESOLVE_RETRIES; attempt++) {
			if (downloadState.cancel) return;
			try {
				item = await MediaItem.fromId(ref.id, ref.type);
				break;
			} catch (err) {
				trace.msg.warn.withContext(`Resolve id ${ref.id} failed (attempt ${attempt + 1}/${RESOLVE_RETRIES})`)(err);
				if (attempt + 1 < RESOLVE_RETRIES) await sleep(RESOLVE_BACKOFF_MS[attempt] ?? 4000);
			}
		}
		if (item !== undefined) yield { item };
		else yield { failed: true, label: `id ${ref.id}` };
	}
}

/** Repli legacy : passe le générateur d'origine (peut mourir au premier throw). */
async function* legacyEntries(src: AsyncGenerator<MediaItem, unknown, unknown>): AsyncGenerator<QueueEntry, unknown, unknown> {
	while (true) {
		let next: IteratorResult<MediaItem, unknown>;
		try {
			next = await src.next();
		} catch (err) {
			trace.msg.warn.withContext("Prefetch failed to pull next media item")(err);
			return;
		}
		if (next.done || next.value === undefined) return;
		yield { item: next.value };
	}
}

let jobs: QueueJob[] = [];
let processing = false;
let nextId = 1;
let trackToken = 1;

const listeners = new Set<() => void>();
let progressPainter: ((job: QueueJob) => void) | null = null;

function notify() {
	for (const cb of listeners) {
		try {
			cb();
		} catch (err) {
			trace.msg.warn.withContext("Queue listener failed")(err);
		}
	}
	persistQueue();
}

// #region Persistance de la queue (DB settings -> restore au restart)
export type SavedSource = { type: "favorites" } | { type: "album"; id: number | string } | { type: "playlist"; id: number | string } | { type: "mix"; id: number | string } | { type: "unknown" };

export type SavedJob = {
	kind: JobKind;
	title: string;
	folderOverride?: string;
	tracksOpen?: boolean;
	source: SavedSource;
};

/** Décrit comment reconstruire la collection d'un job (les instances ne sont pas sérialisables). */
function describeCollection(collection: MediaCollection): SavedSource {
	try {
		if (collection instanceof FavoriteTracks) return { type: "favorites" };
		if (collection instanceof Album) return { type: "album", id: collection.id };
		if (collection instanceof Playlist) return { type: "playlist", id: collection.uuid };
		if (collection instanceof MixCollection) return { type: "mix", id: collection.mixId };
	} catch {
		// instanceof inter-version : repli unknown
	}
	return { type: "unknown" };
}

async function materializeSource(source: SavedSource): Promise<MediaCollection | null> {
	try {
		switch (source.type) {
			case "favorites":
				return new FavoriteTracks();
			case "album":
				return (await Album.fromId(source.id)) ?? null;
			case "playlist":
				return (await Playlist.fromId(source.id)) ?? null;
			case "mix":
				return (await MixCollection.fromId(source.id)) ?? null;
			default:
				return null;
		}
	} catch (err) {
		trace.msg.warn.withContext("Cannot materialize saved collection")(err);
		return null;
	}
}

/** Sauvegarde les jobs en attente/actifs à chaque changement (survit au restart). */
function persistQueue(): void {
	try {
		settings.savedQueue = jobs
			.filter((j) => j.status === "queued" || j.status === "active")
			.map((j) => ({
				kind: j.kind,
				title: j.title,
				folderOverride: j.folderOverride,
				tracksOpen: j.tracksOpen ?? false,
				source: describeCollection(j.collection),
			}));
	} catch (err) {
		trace.msg.warn.withContext("Cannot persist queue")(err);
	}
}

let restored = false;

/**
 * Recharge la queue sauvegardée (appelée une fois au démarrage).
 * Les jobs repartent en queued et reprennent automatiquement ;
 * les tracks déjà téléchargées sont skippées via l'historique.
 */
export async function restoreSavedQueue(): Promise<void> {
	if (restored) return;
	restored = true;
	const saved = settings.savedQueue ?? [];
	if (saved.length === 0) return;
	// Consomme la sauvegarde (les ré-enqueues la réécrivent au fil de l'eau)
	settings.savedQueue = [];
	for (const s of saved) {
		try {
			const collection = await materializeSource(s.source);
			if (collection === null) {
				trace.msg.warn.withContext(`Skipping unrestorable saved job "${s.title}"`)({});
				continue;
			}
			const job = await enqueueCollection(collection, undefined, s.kind);
			if (job !== null) {
				if (s.title) job.title = s.title;
				if (s.folderOverride !== undefined) job.folderOverride = s.folderOverride;
				if (s.tracksOpen === true) job.tracksOpen = true;
			}
		} catch (err) {
			trace.msg.warn.withContext(`Cannot restore saved job "${s.title}"`)(err);
		}
	}
	notify();
}
// #endregion

function paint(job: QueueJob) {
	try {
		progressPainter?.(job);
	} catch (err) {
		trace.msg.warn.withContext("Queue progress painter failed")(err);
	}
}

/** L'island s'abonne pour re-rendre la liste ( changements structurels ). */
export function onQueueChange(cb: () => void): () => void {
	listeners.add(cb);
	unloads.add(() => listeners.delete(cb));
	return () => listeners.delete(cb);
}

/** L'island enregistre ici le patch léger des barres de progression (ticks). */
export function setQueueProgressPainter(fn: ((job: QueueJob) => void) | null) {
	progressPainter = fn;
}

export function getJobs(): QueueJob[] {
	return jobs;
}

/** Vrai si la queue a du travail (actif ou en attente). */
export function isQueueBusy(): boolean {
	return jobs.some((j) => j.status === "queued" || j.status === "active");
}

/** Position d'un job favoris dans la file (pour les labels). */
export function getFavoritesQueueInfo(): { status: JobStatus; pos: number } | null {
	const queued = jobs.filter((j) => j.status === "queued");
	const fav = jobs.find((j) => j.kind === "favorites" && (j.status === "queued" || j.status === "active"));
	if (!fav) return null;
	if (fav.status === "active") return { status: "active", pos: 0 };
	return { status: "queued", pos: queued.findIndex((j) => j.id === fav.id) + 1 };
}

export async function enqueueCollection(collection: MediaCollection, uiButton?: CtxButton, kind: JobKind = "collection"): Promise<QueueJob | null> {
	const total = await collection.count();
	if (total === 0) return null;
	const title = (await collection.title()) ?? `${total} tracks`;
	const job: QueueJob = {
		id: nextId++,
		kind,
		title,
		total,
		done: 0,
		succeeded: 0,
		failed: 0,
		skipped: 0,
		status: "queued",
		collection,
		uiButton,
		current: new Map<string, ActiveTrack>(),
	};
	jobs.push(job);
	if (uiButton) {
		const pos = jobs.filter((j) => j.status === "queued").findIndex((j) => j.id === job.id) + 1;
		uiButton.text = pos > 1 || jobs.some((j) => j.status === "active") ? t("hd.queued", { n: pos }) : t("ctx.tracks", { n: total });
	}
	notify();
	void ensureProcessing();
	return job;
}

/** Toggle pour les Tracks likés : queue si absent, retire/annule si présent. */
export async function toggleFavorites(): Promise<"queued" | "removed" | "cancelled" | "empty"> {
	const existing = jobs.find((j) => j.kind === "favorites" && (j.status === "queued" || j.status === "active"));
	if (existing) {
		if (existing.status === "queued") {
			removeJob(existing.id);
			return "removed";
		}
		cancelJob(existing.id);
		return "cancelled";
	}
	const job = await enqueueCollection(new FavoriteTracks(), undefined, "favorites");
	return job ? "queued" : "empty";
}

export function cancelJob(id: number) {
	const job = jobs.find((j) => j.id === id);
	if (!job) return;
	if (job.status === "queued") {
		jobs = jobs.filter((j) => j.id !== id);
		notify();
		return;
	}
	if (job.status === "active") {
		downloadState.cancel = true;
		setBannerStatus(`Stopping after current tracks... (${job.title})`);
	}
}

export function removeJob(id: number) {
	const job = jobs.find((j) => j.id === id);
	if (!job || job.status === "active") return;
	jobs = jobs.filter((j) => j.id !== id);
	notify();
}

/** Dossier de destination spécifique au job (s'applique aux tracks restantes). */
export function setJobFolder(id: number, folder: string | undefined) {
	const job = jobs.find((j) => j.id === id);
	if (!job || (job.status !== "queued" && job.status !== "active")) return;
	job.folderOverride = folder;
	notify();
}

export function cancelAll() {
	jobs = jobs.filter((j) => j.status === "active" || j.status === "done" || j.status === "stopped");
	if (jobs.some((j) => j.status === "active")) {
		downloadState.cancel = true;
		setBannerStatus("Stopping after current tracks...");
	}
	notify();
}

export function clearFinished() {
	const before = jobs.length;
	jobs = jobs.filter((j) => j.status === "queued" || j.status === "active");
	if (jobs.length !== before) notify();
}

/** Reordonne les jobs "queued" : l'actif reste en place, les terminés ne bougent pas. */
export function moveJob(id: number, toQueuedIndex: number) {
	const queuedIds = jobs.filter((j) => j.status === "queued").map((j) => j.id);
	const from = queuedIds.findIndex((qid) => qid === id);
	if (from === -1) return;
	queuedIds.splice(from, 1);
	const to = Math.max(0, Math.min(queuedIds.length, toQueuedIndex));
	queuedIds.splice(to, 0, id);
	const byId = new Map(jobs.map((j) => [j.id, j] as const));
	let k = 0;
	jobs = jobs.map((j) => (j.status === "queued" ? byId.get(queuedIds[k++])! : j));
	notify();
}

async function ensureProcessing() {
	if (processing) return;
	processing = true;
	try {
		while (true) {
			const job = jobs.find((j) => j.status === "queued");
			if (!job) break;
			await runJob(job);
		}
	} finally {
		processing = false;
		if (!isQueueBusy()) {
			downloadState.active = false;
			downloadState.cancel = false;
		}
	}
}

async function runJob(job: QueueJob) {
	const { collection, uiButton } = job;
	const trackCount = job.total;
	const defaultText = uiButton ? (uiButton.text = `Download ${trackCount} tracks`) : undefined;
	const downloadFolder = settings.defaultPath ?? (trackCount > 1 ? await getDownloadFolder() : undefined);

	if (trackCount > 1 && settings.defaultPath === undefined && downloadFolder === undefined) {
		if (uiButton && defaultText !== undefined) uiButton.text = defaultText;
		job.status = "stopped";
		notify();
		return;
	}

	// Le dossier cible est vérifié UNE fois avant de démarrer (jamais un
	// popup d'erreur par track) : dossier supprimé/déplacé/disque absent ->
	// un seul avertissement et le job s'arrête proprement.
	const folderWarned = { value: false };
	const startBase = job.folderOverride ?? downloadFolder;
	if (trackCount > 1 && startBase !== undefined && !(await stage("ensure-dir", () => ensureDir(String(startBase))))) {
		if (uiButton && defaultText !== undefined) uiButton.text = defaultText;
		job.status = "stopped";
		warnFolderOnce(job, startBase, folderWarned);
		notify();
		return;
	}

	job.status = "active";
	downloadState.active = true;
	downloadState.cancel = false;
	uiButton?.elem?.classList.add("download-button");
	setBannerTotal(trackCount);
	notify();

	try {
		// Résolution résiliente : chaque track est résolue avec retry, un échec
		// persistant devient une entrée {failed} comptée (plus jamais de queue
		// amputée en silence à cause d'un seul TIMEOUT).
		const refs = await rawRefs(collection);
		const entries: AsyncGenerator<QueueEntry, unknown, unknown> = refs !== null ? resolveEntries(refs) : legacyEntries(await collection.mediaItems());
		const width = Math.min(MAX_CONCURRENT, trackCount);

		// Prédiction suivante : pendant que les workers téléchargent, un pump
		// résout en avance les N prochains items (store + qualité), pour que
		// les workers n'attendent jamais la résolution.
		const LOOKAHEAD = 10;
		const ready: QueueEntry[] = [];
		let genDone = false;

		const prefetch = (async () => {
			try {
				while (true) {
					if (downloadState.cancel) break;
					if (ready.length >= LOOKAHEAD) {
						await sleep(25);
						continue;
					}
					let next: IteratorResult<QueueEntry, unknown>;
					try {
						next = await entries.next();
					} catch (err) {
						trace.msg.warn.withContext("Prefetch failed to pull next media item")(err);
						break;
					}
					if (next.done || next.value === undefined) break;
					ready.push(next.value);
				}
			} finally {
				genDone = true;
			}
		})();

		const takeNext = async (): Promise<QueueEntry | null> => {
			while (true) {
				if (downloadState.cancel) return null;
				const entry = ready.shift();
				if (entry !== undefined) return entry;
				if (genDone) return null;
				await sleep(10);
			}
		};

		// Noms déjà réservés par ce job (anti-écrasement entre deux tracks
		// mappées vers le même nom de fichier, voir claimUniqueFileName).
		const usedPaths = new Set<string>();

		const worker = async () => {
			while (true) {
				if (downloadState.cancel) break;
				const pulled = await takeNext();
				if (pulled === null) break;
				// Track impossible à résoudre (TIMEOUT persistant, track retirée...)
				// -> échec compté, la queue CONTINUE au lieu de mourir.
				if ("failed" in pulled) {
					job.failed++;
					job.done++;
					setBannerCurrent(job.done - 1, trackCount, `${job.title} — failed to resolve (${pulled.label})`);
					notify();
					paint(job);
					continue;
				}
				let mediaItem = pulled.item;
				const originalId = mediaItem.id;

				// Déjà téléchargée (historique) -> skip sans re-télécharger
				if (isDownloaded(originalId)) {
					job.skipped++;
					job.done++;
					setBannerCurrent(job.done - 1, trackCount, `${job.title} — skipped (already downloaded)`);
					notify();
					continue;
				}

				const fallbackLabel = `#${job.done + 1} (id ${mediaItem.id})`;
				setBannerCurrent(job.done, trackCount, `${job.title} — ${fallbackLabel}`);

				let label = fallbackLabel;
				let trackKey: string | undefined;
				try {
					if (settings.useRealMAX) {
						if (uiButton) uiButton.text = `Checking RealMax...`;
						setBannerStatus(`Checking RealMax...`);
						mediaItem = (await stage("realmax", () => mediaItem.max())) ?? mediaItem;
					}

					if (uiButton) uiButton.text = `Loading tags...`;
					setBannerStatus(`Loading tags...`);
					const { tags } = await stage("tags", () => mediaItem.flacTags());
					label = tags.artist && tags.title ? `${tags.artist} – ${tags.title}` : (tags.title ?? fallbackLabel);
					trackKey = `${mediaItem.id}:${trackToken++}`;
					let cover: string | undefined;
					try {
						cover = await stage("cover", () => mediaItem.coverUrl());
					} catch {
						cover = undefined;
					}
					job.current.set(trackKey, { key: trackKey, label, cover });
					setBannerCurrent(job.done, trackCount, `${job.title} — ${label}`);

					if (uiButton) uiButton.text = `Fetching filename...`;
					setBannerStatus(`Fetching filename... ${label}`);
					const rawFileName = await stage("filename", () => getFileName(mediaItem, settings.downloadQuality));

					if (uiButton) uiButton.text = `Fetching download path...`;
					const baseFolder = job.folderOverride ?? downloadFolder;
					// Deux tracks de la même collection vers le même nom de fichier
					// -> la 2e obtient " (2)" au lieu d'écraser la 1re sur disque.
					const fileName = baseFolder !== undefined ? claimUniqueFileName(usedPaths, baseFolder, rawFileName) : rawFileName;
					// String unique calculée en local (cf. autoDownload : pas de tableau vers le natif).
					const path = baseFolder !== undefined ? joinPath(baseFolder, fileName) : await stage("save-dialog", () => getDownloadPath(fileName));
					if (path === undefined) {
						if (trackKey !== undefined) job.current.delete(trackKey);
						break;
					}

					// Le dossier parent (dossier choisi + sous-dossiers du pathFormat)
					// est créé/vérifié ici : un dossier cible indisponible donne UN
					// seul avertissement par job, pas un popup par track.
					if (!(await stage("ensure-dir", () => ensureDir(parentDir(path))))) {
						if (trackKey !== undefined) job.current.delete(trackKey);
						job.failed++;
						job.done++;
						setBannerCurrent(job.done - 1, trackCount, `${job.title} — folder unavailable`);
						warnFolderOnce(job, baseFolder ?? parentDir(path), folderWarned);
						notify();
						paint(job);
						continue;
					}

					// Double sécurité : le fichier existe déjà sur disque -> skip + synchro historique
					if (await stage("file-exists", () => fileExists(path))) {
						if (trackKey !== undefined) job.current.delete(trackKey);
						markDownloaded(originalId, mediaItem.id);
						job.skipped++;
						job.done++;
						setBannerCurrent(job.done - 1, trackCount, `${job.title} — skipped (file exists)`);
						notify();
						continue;
					}

					if (uiButton) uiButton.text = `Downloading...`;
					setBannerStatus(`Downloading... ${label}`);
					setBannerFileProgress(0);
					const itemForDownload = mediaItem;
					const clearInterval = safeInterval(
						unloads,
						async () => {
							const progress = await itemForDownload.downloadProgress();
							if (progress === undefined) return;
							const { total, downloaded } = progress;
							const entry = trackKey !== undefined ? job.current.get(trackKey) : undefined;
							if (entry && total !== undefined && downloaded !== undefined) {
								entry.downloaded = downloaded;
								entry.total = total;
							}
							if (total === undefined || downloaded === undefined) return;
							const percent = total > 0 ? (downloaded / total) * 100 : 0;
							uiButton?.elem?.style.setProperty("--progress", `${percent}%`);
							const downloadedMB = (downloaded / 1048576).toFixed(0);
							const totalMB = (total / 1048576).toFixed(0);
							if (uiButton) uiButton.text = `Downloading... ${downloadedMB}/${totalMB}MB ${percent.toFixed(0)}%`;
							setBannerFileProgress(percent, downloadedMB, totalMB);
							paint(job);
						},
						50,
					);
					try {
						// Écriture fichier sérialisée : un seul download natif à la
						// fois, sinon le flux d'une track peut atterrir dans le
						// fichier d'une autre (bon nom/tags, mauvais audio).
						await stage("download", () => withDownloadSlot(() => itemForDownload.download(path, settings.downloadQuality)));
						job.succeeded++;
						markDownloaded(originalId, itemForDownload.id);
						await saveLyricsForTrack(itemForDownload, path, label, tags.title);
						await saveMetaForTrack(itemForDownload, path, label, tags.title);
					} catch (err) {
						job.failed++;
						trace.msg.err.withContext(`Failed to download ${label} :: ${formatError(err)}`)(err);
						setBannerStatus(`Failed: ${label}`);
					} finally {
						clearInterval();
					}
				} catch (err) {
					// Échec de préparation (realmax/tags/cover/filename/dialog/file-exists) :
					// compté en échec avec l'étape fautive au lieu de tuer tout le job.
					job.failed++;
					trace.msg.err.withContext(`Failed to prepare ${fallbackLabel} :: ${formatError(err)}`)(err);
					setBannerStatus(`Failed (prepare): ${fallbackLabel}`);
				}
				if (trackKey !== undefined) job.current.delete(trackKey);
				job.done++;
				setBannerCurrent(job.done - 1, trackCount, `${job.title} — ${label}`);
				notify();
			}
		};

		await Promise.all([prefetch, ...Array.from({ length: width }, () => worker())]);
		// Filet de sécurité : si le générateur est mort en route (cas legacy),
		// les tracks manquantes sont comptées en échec au lieu de fausser done/total.
		if (!downloadState.cancel && job.done < trackCount) {
			const missing = trackCount - job.done;
			job.failed += missing;
			job.done += missing;
			notify();
		}
		if (downloadState.cancel) {
			job.status = "stopped";
			setBannerStatus(`Stopped – ${job.succeeded}/${trackCount} downloaded (${job.title})`);
		} else {
			job.status = "done";
			setBannerDone(job.succeeded, job.failed, trackCount, job.skipped);
		}
	} finally {
		if (uiButton && defaultText !== undefined) uiButton.text = defaultText;
		uiButton?.elem?.classList.remove("download-button");
		uiButton?.elem?.style.removeProperty("--progress");
		notify();
	}
}
