import * as esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["server/prod.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: "build/server.mjs",
  external: ["pg", "@electric-sql/pglite"],
});
