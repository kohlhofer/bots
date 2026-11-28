// How alike two texts are, by their terms (recall.ts `terms`, with the words every persona uses left out). No model.
import { terms } from "./recall.ts";

/** Words that say nothing about what a persona or a skill is for. */
const STOP = new Set(["the", "and", "for", "you", "your", "are", "with", "that", "this", "when", "from", "have", "not", "but", "can", "will", "all", "any", "use", "its", "then", "than", "into", "per", "who", "how", "what", "should", "must", "also", "each", "one", "they", "their", "been", "was", "were", "has", "had", "would", "could", "may", "only", "just", "about", "after", "before", "over", "out", "off", "too", "very", "more", "most", "some", "such", "other", "these", "those", "there", "here", "which", "while", "where", "if", "is", "it", "in", "on", "to", "of", "an", "as", "at", "be", "by", "or", "do", "no", "so", "we", "he", "me", "my", "up"]);

/** The distinct terms of the text, without the stop words. */
export const termSet = (text: string): Set<string> => new Set(terms(text).filter((t) => !STOP.has(t)));

/** |A ∩ B| / |A ∪ B|; 0 when both are empty. */
export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
	if (!a.size || !b.size) return 0;
	let both = 0;
	for (const t of a) if (b.has(t)) both++;
	return both / (a.size + b.size - both);
}
