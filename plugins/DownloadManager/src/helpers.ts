import { MediaItem, safeTimeout, type redux } from "@luna/lib";
import type { LunaUnloads } from "@luna/core";
import { showOpenDialog, showSaveDialog } from "@luna/lib.native";
import { settings } from "./Settings";

import sanitize from "sanitize-filename";

export const getDownloadFolder = async () => {
	const { canceled, filePaths } = await showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
	if (!canceled) return filePaths[0];
};
export const getDownloadPath = async (defaultPath: string) => {
	const { canceled, filePath } = await showSaveDialog({
		defaultPath,
		filters: [{ name: "", extensions: [defaultPath ?? "*"] }],
	});
	if (!canceled) return filePath;
};
export const getFileName = async (mediaItem: MediaItem, audioQuality?: redux.AudioQuality) => {
	const fileName = `${settings.pathFormat}.${await mediaItem.fileExtension(audioQuality)}`;
	const { tags } = await mediaItem.flacTags();
	return renderTagTemplate(fileName, tags, true);
};

/** Remplace les {tags} par leurs valeurs (sanitize ou brut selon le contexte). */
export const renderTagTemplate = (template: string, tags: Record<string, unknown>, sanitizeValues: boolean) => {
	let out = template;
	for (const tag of MediaItem.availableTags) {
		let tagValue: unknown = tags[tag];
		if (Array.isArray(tagValue)) tagValue = tagValue[0];
		if (tagValue === undefined || tagValue === null) continue;
		const rendered = sanitizeValues ? sanitize(String(tagValue)) : String(tagValue);
		out = out.split(`{${tag}}`).join(rendered);
	}
	return out;
};

/**
 * Sleep lié aux unloads (via le safeTimeout de @luna/lib) : aucun timer
 * ne survit au déchargement du plugin, contrairement à un setTimeout brut.
 * Note : après un unload, la promesse ne se résout tout simplement jamais.
 */
export const safeSleep = (unloads: LunaUnloads, ms: number): Promise<void> =>
	new Promise<void>((res) => {
		safeTimeout(unloads, res, ms);
	});

/**
 * Exécute fn en préfixant toute erreur avec le nom de l'étape.
 * La cause d'origine est préservée (`cause`) pour le diagnostic.
 */
export async function stage<T>(name: string, fn: () => Promise<T>): Promise<T> {
	try {
		return await fn();
	} catch (err) {
		throw new Error(`[${name}] ${err instanceof Error ? err.message : String(err)}`, { cause: err });
	}
}

/**
 * Joint deux segments façon path.join, SANS passer par le pont IPC natif.
 * Le séparateur / est accepté partout par Node (y compris sur Windows),
 * et on ne fait plus transiter que des strings simples vers le natif.
 */
export function joinPath(dir: string, file: string): string {
	const d = String(dir).replace(/[/\\]+$/, "");
	return `${d}/${String(file)}`;
}

/** Dossier parent d'un chemin fichier, calcul local (évite un aller-retour IPC). */
export function parentDir(filePath: string): string {
	const p = String(filePath);
	const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
	return i >= 0 ? p.slice(0, i) : "";
}

/**
 * Résumé d'erreur copiable incluant la chaîne des causes + stacks.
 * (un "Error: An object could not be cloned." seul ne dit pas QUEL appel a échoué)
 */
export function formatError(err: unknown, maxStackLines = 6): string {
	const parts: string[] = [];
	const seen = new Set<unknown>();
	let cur: unknown = err;
	while (cur !== null && cur !== undefined && !seen.has(cur)) {
		seen.add(cur);
		if (cur instanceof Error) {
			const stackLines = (cur.stack ?? "")
				.split("\n")
				.slice(1, 1 + maxStackLines)
				.map((l) => l.trim())
				.filter(Boolean);
			parts.push(`${cur.name}: ${cur.message}${stackLines.length > 0 ? ` @ ${stackLines.join(" <- ")}` : ""}`);
			cur = (cur as { cause?: unknown }).cause;
		} else if (typeof DOMException !== "undefined" && cur instanceof DOMException) {
			// Erreur de structured clone : JSON.stringify donne "{}", on lit name/message/stack.
			const stackLines = ((cur as unknown as { stack?: string }).stack ?? "")
				.split("\n")
				.slice(1, 1 + maxStackLines)
				.map((l) => l.trim())
				.filter(Boolean);
			parts.push(`${cur.name}: ${cur.message}${stackLines.length > 0 ? ` @ ${stackLines.join(" <- ")}` : ""}`);
			break; // DOMException n'a pas de chaîne cause
		} else if (typeof cur === "object") {
			try {
				parts.push(`object: ${JSON.stringify(cur).slice(0, 500)}`);
			} catch {
				parts.push("object: <unstringifiable>");
			}
			break;
		} else {
			parts.push(String(cur).slice(0, 500));
			break;
		}
	}
	return parts.join(" | caused by: ") || "<empty error>";
}
