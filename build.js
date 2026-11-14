/**
 * Vite build script for DeepSeek Memory (Chromium only).
 *
 * Builds three bundles: content, background, and injected (MAIN world hook).
 */

import { build } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import {
  copyFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  statSync,
  readFileSync,
  writeFileSync,
} from "fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distFolderName = "dist";

const sharedResolve = {
  alias: {
    "dsm-platform-globals": resolve(__dirname, "src/platform/globals-chrome.js"),
  },
};

const sharedDefine = {
  "process.env.NODE_ENV": '"production"',
};

const builds = [
  // Content Script
  {
    plugins: [svelte()],
    resolve: sharedResolve,
    esbuild: { charset: "ascii" },
    build: {
      emptyOutDir: true,
      outDir: resolve(__dirname, distFolderName),
      rollupOptions: {
        input: resolve(__dirname, "src/content/index.js"),
        output: { format: "iife", entryFileNames: "content.js", assetFileNames: "content.[ext]", inlineDynamicImports: true },
        treeshake: false,
      },
      cssCodeSplit: false,
      minify: true,
      sourcemap: false,
    },
    define: sharedDefine,
  },
  // Background Service Worker
  {
    plugins: [],
    resolve: sharedResolve,
    esbuild: { charset: "ascii" },
    build: {
      emptyOutDir: false,
      outDir: resolve(__dirname, distFolderName),
      rollupOptions: {
        input: resolve(__dirname, "src/background/index.js"),
        output: { format: "iife", entryFileNames: "background.js", inlineDynamicImports: true },
        treeshake: false,
      },
      minify: true,
      sourcemap: false,
    },
    define: sharedDefine,
  },
  // Injected Script (MAIN world)
  {
    plugins: [],
    resolve: sharedResolve,
    esbuild: { charset: "ascii" },
    build: {
      emptyOutDir: false,
      outDir: resolve(__dirname, distFolderName),
      rollupOptions: {
        input: resolve(__dirname, "src/injected/index.js"),
        output: { format: "iife", entryFileNames: "injected.js", inlineDynamicImports: true },
        treeshake: false,
      },
      minify: true,
      sourcemap: false,
    },
    define: sharedDefine,
  },
];

function copyRecursiveSync(src, dest) {
  if (statSync(src).isDirectory()) {
    if (!existsSync(dest)) mkdirSync(dest, { recursive: true });
    readdirSync(src).forEach((child) => copyRecursiveSync(resolve(src, child), resolve(dest, child)));
  } else {
    copyFileSync(src, dest);
  }
}

function copyIcons(distDir) {
  // Icons are pre-rendered in static/icons so the build needs no native image library.
  const iconDir = resolve(__dirname, "static/icons");
  if (!existsSync(iconDir)) {
    console.warn("static/icons not found: skipping icons.");
    return;
  }
  for (const name of readdirSync(iconDir)) {
    if (name.endsWith(".png")) copyFileSync(resolve(iconDir, name), resolve(distDir, name));
  }
}

async function run() {
  for (const config of builds) {
    await build({ ...config, configFile: false });
  }

  const distDir = resolve(__dirname, distFolderName);
  const manifestPath = resolve(__dirname, "static/manifest.json");
  let manifest = JSON.parse(readFileSync(manifestPath, "utf8"));

  writeFileSync(resolve(distDir, "manifest.json"), JSON.stringify(manifest, null, 2));

  copyIcons(distDir);

  console.log(`\nBuild complete: ${distFolderName}/`);
}

run().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
