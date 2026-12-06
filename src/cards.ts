// Every kind of approval card behind one shape. A kind's own module says what its card is, how the Approvals page draws it and
// what the owner's answer does; the runtime keeps one list of kinds (Runtime.cardKinds) and lists, counts, announces and answers
// cards by going through it, and writes the decision log's generic lines from it. A new kind is a CardKind and one entry in that
// list. Nothing here is a plugin's yet: a plugin kind would come through the plugin API, as a kind built from what it declares.

export type Answer = { status: number; body: unknown };
export type Decision = "once" | "reject";

// biome-ignore lint/suspicious/noExplicitAny: the list holds kinds of every card type; each kind is typed where it is made.
export interface CardKind<C extends { id: string } = any> {
	/** The `kind` the Approvals list and the approval events carry. */
	readonly kind: string;
	/** The ids this kind answers. */
	readonly id: RegExp;
	/** Decision lines the kind writes itself, with more than the runtime knows: "all" (the card's arrival and its answer) or only "added". */
	readonly logs?: "all" | "added";
	/** The cards waiting, oldest first. */
	pending(): C[];
	/** How many wait on the owner (the status count); pending().length when absent. */
	count?(): number;
	/** The card as the Approvals page draws it. */
	json(c: C): unknown;
	/** The card as the page draws it when that needs more than the card (a read of the store); json when absent. */
	view?(c: C): Promise<unknown>;
	/** The persona and run the card is listed under: who asked, in the run that asked. */
	who(c: C): { persona: string; run: string };
	/** Listed before every card that is not: one a running run is held on. */
	first?(c: C): boolean;
	/** Waits on the owner rather than on a persona (HouseEnv.waiting); true when absent. */
	waits?(c: C): boolean;
	/** The owner's notice when a card is added, and its id; a kind without one adds its cards quietly. */
	notice?(c: C): { text: string; id: string };
	/** The owner's answer, with the body the page sent (the hash it showed, a reason). */
	answer(id: string, decision: Decision, body: Record<string, unknown>): Answer | Promise<Answer>;
}

/** One listed card: its kind, the card, and the persona and run it is listed under. */
export type Listed = { kind: CardKind; card: { id: string }; persona: string; run: string };

/**
 * Every card waiting, in the Approvals page's one order: the cards listed first (a browser card a run waits on), then each kind in the
 * list's order, each oldest first, so a card arriving later never moves one under the pointer. A card that cannot be read for its
 * listing is logged and left out, so one bad card does not take the list down.
 */
export function listCards(kinds: readonly CardKind[], log: (line: string) => void): Listed[] {
	const head: Listed[] = [];
	const rest: Listed[] = [];
	for (const kind of kinds)
		for (const card of kind.pending()) {
			try {
				const who = kind.who(card);
				(kind.first?.(card) ? head : rest).push({ kind, card, persona: who.persona, run: who.run });
			} catch (err) {
				log(`WARN ${kind.kind} card ${card.id} cannot be listed: ${(err as Error).message}`);
			}
		}
	return [...head, ...rest];
}

/** The listed cards as the page draws them; a card that cannot be drawn is logged and left out. */
export async function drawCards(listed: readonly Listed[], log: (line: string) => void, full: boolean): Promise<unknown[]> {
	const out = await Promise.all(
		listed.map(async (l) => {
			try {
				return [full && l.kind.view ? await l.kind.view(l.card) : l.kind.json(l.card)];
			} catch (err) {
				log(`WARN ${l.kind.kind} card ${l.card.id} cannot be listed: ${(err as Error).message}`);
				return [];
			}
		}),
	);
	return out.flat();
}

/** The kind whose ids include this one. */
export const kindOf = (kinds: readonly CardKind[], id: string): CardKind | undefined => kinds.find((k) => k.id.test(id));

/** How many cards wait on the owner, across every kind. */
export const countCards = (kinds: readonly CardKind[]): number => kinds.reduce((n, k) => n + (k.count ? k.count() : k.pending().length), 0);
