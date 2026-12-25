// Stylesheets a component imports: Vite bundles them into ui/app/app.css.
declare module "*.css";
// A file read as text at build time (Vite): the starter bots' persona.md.
declare module "*.md?raw" {
	const text: string;
	export default text;
}
