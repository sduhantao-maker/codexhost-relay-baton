/** A PNG is bundled as a data URL: esbuild's `dataurl` loader (scripts/build.mjs), and a matching plugin in vitest.config.ts. */
declare module "*.png" {
  const dataUrl: string;
  export default dataUrl;
}
