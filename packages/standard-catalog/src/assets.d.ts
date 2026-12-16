// Recipe documents and templates are imported as text and embedded in the bundle.
declare module "*.yml" {
  const text: string;
  export default text;
}
declare module "*.hbs" {
  const text: string;
  export default text;
}
