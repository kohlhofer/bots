// A name that links to its chat when it is a persona's: "you" for the owner, the plain id for anyone else.
import { who } from "../lib/index.ts";
import { usePersonas } from "../data/queries.ts";

export function NameLink({ id }: { id: string }) {
	const { owner, personas, errors } = usePersonas();
	if (id === owner.id) return <>you</>;
	if (!personas.some((p) => p.id === id) && !(id in errors)) return <>{id}</>;
	return <a href={"#/p/" + encodeURIComponent(id)}>{who(id)}</a>;
}
