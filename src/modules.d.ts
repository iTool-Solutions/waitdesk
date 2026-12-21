// Wrangler bundles .html files as text modules (default module rules).
declare module "*.html" {
  const content: string;
  export default content;
}
