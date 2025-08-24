#!/usr/bin/env node
/**
 * gitignore-recommender MCP server
 *
 * Provides a tool `recommend_gitignore` that:
 *  - Analyzes a target workspace directory for languages, frameworks, and markers
 *  - Matches detected items to templates from https://github.com/github/gitignore
 *  - Fetches the recommended .gitignore template(s) from the repo and returns them
 *
 * Notes:
 *  - By default this tool analyzes the workspace path:
 *      d:/dev/projects/mcpservers
 *    You can override by passing `workspacePath` in the tool arguments.
 */

import { readdir, stat, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const DEFAULT_WORKSPACE = process.env.WORKSPACE_PATH;

/**
 * Lightweight recursive directory walk that collects filenames and counts file extensions.
 */
async function walkDir(root: string, maxFiles = 20000) {
  const files: string[] = [];
  const extensions: Record<string, number> = {};
  const markers = new Set<string>();
  let visited = 0;

  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (visited++ > maxFiles) return;
      try {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          // skip node_modules and .git folders to speed up
          if (e.name === "node_modules" || e.name === ".git") continue;
          await walk(full);
        } else if (e.isFile()) {
          files.push(full);
          const ext = path.extname(e.name).toLowerCase();
          if (ext) extensions[ext] = (extensions[ext] || 0) + 1;
          // detect marker filenames
          const name = e.name.toLowerCase();
          if (name === "package.json") markers.add("package.json");
          if (name === "requirements.txt") markers.add("requirements.txt");
          if (name === "pyproject.toml") markers.add("pyproject.toml");
          if (name === "go.mod") markers.add("go.mod");
          if (name === "cargo.toml" || name === "cargo.lock" || name === "cargo.toml") markers.add("cargo");
          if (name.endsWith(".csproj") || name === "global.json") markers.add("dotnet");
          if (name === "pom.xml" || name === "build.gradle") markers.add("java");
          if (name === "gemfile") markers.add("ruby");
          if (name === "composer.json") markers.add("php");
          if (name === "pubspec.yaml") markers.add("dart");
          if (name === "podfile" || name.endsWith(".xcodeproj")) markers.add("xcode");
          if (name === "gradle" || name === "settings.gradle") markers.add("android");
          if (name === "dockerfile") markers.add("docker");
          if (name === "package-lock.json" || name === "yarn.lock" || name === "pnpm-lock.yaml") markers.add("node-lock");
          // IDE indicators
          if (e.name === ".vscode") markers.add("vscode");
          if (e.name.endsWith(".sln")) markers.add("visualstudio");
        }
      } catch {
        // ignore permission errors
      }
    }
  }

  try {
    await walk(root);
  } catch (err) {
    // bail on invalid paths
  }

  return { files, extensions, markers: Array.from(markers) };
}

/**
 * Mapping from detected markers/languages to github/gitignore template names.
 * Keys are heuristics; values are exact filenames (without .gitignore).
 */
const TEMPLATE_MAP: Record<string, string[]> = {
  // language markers
  ".js": ["Node"],
  ".ts": ["Node"],
  ".py": ["Python"],
  ".java": ["Java"],
  ".go": ["Go"],
  ".rs": ["Rust"],
  ".rb": ["Ruby"],
  ".php": ["PHP"],
  ".cs": ["VisualStudio"],
  ".swift": ["Swift"],
  ".kt": ["Android", "Kotlin"],
  ".dart": ["Dart"],
  ".scala": ["Scala"],
  ".clj": ["Clojure"],
  // file markers
  "package.json": ["Node"],
  "requirements.txt": ["Python"],
  "pyproject.toml": ["Python"],
  "go.mod": ["Go"],
  "cargo": ["Rust"],
  "pom.xml": ["Java"],
  "build.gradle": ["Java"],
  "gemfile": ["Ruby"],
  "composer.json": ["PHP"],
  "podfile": ["Objective-C", "Swift"],
  "docker": ["Docker"],
  "android": ["Android"],
  "xcode": ["Swift", "Objective-C"],
  "vscode": ["VisualStudioCode", "JetBrains"],
  "visualstudio": ["VisualStudio"],
  "node-lock": ["Node"],
};

/**
 * Try to fetch a template from github/gitignore raw content.
 * Returns {name,url,content} or throws Error.
 */
async function fetchTemplate(templateName: string) {
  const url = `https://raw.githubusercontent.com/github/gitignore/main/${encodeURIComponent(templateName)}.gitignore`;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Failed to fetch ${templateName}: ${resp.status}`);
    const text = await resp.text();
    return { name: templateName, url, text };
  } catch (err) {
    throw err;
  }
}

/**
 * Build recommendations from analysis results.
 */
async function buildRecommendations(analysis: { extensions: Record<string, number>; markers: string[] }) {
  const scores: Record<string, number> = {};
  // score by extensions
  for (const ext of Object.keys(analysis.extensions)) {
    const mapped = TEMPLATE_MAP[ext] ?? TEMPLATE_MAP[ext.toLowerCase()];
    if (mapped) {
      for (const t of mapped) scores[t] = (scores[t] || 0) + analysis.extensions[ext];
    }
  }
  // score by markers
  for (const m of analysis.markers) {
    const mapped = TEMPLATE_MAP[m];
    if (mapped) {
      for (const t of mapped) scores[t] = (scores[t] || 0) + 50;
    }
  }
  // fallback: if no scores, look for common files in workspace (node vs python)
  if (Object.keys(scores).length === 0) {
    if (analysis.extensions[".js"] || analysis.extensions[".ts"]) scores["Node"] = 10;
    if (analysis.extensions[".py"]) scores["Python"] = 10;
  }

  const ranked = Object.entries(scores)
    .sort((a, b) => b[1] - a[1])
    .map(([name, score]) => ({ name, score }));

  const results: Array<{ templateName: string; score: number; reason: string; url?: string; contentSnippet?: string }> = [];

  for (const r of ranked) {
    try {
      const tpl = await fetchTemplate(r.name);
      results.push({
        templateName: r.name,
        score: r.score,
        reason: `Detected usage score ${r.score}`,
        url: tpl.url,
        contentSnippet: tpl.text.split("\n").slice(0, 40).join("\n"),
      });
    } catch {
      // If fetching the mapped name fails, attempt fallback variants (lowercase, with-space)
      const alt = r.name;
      try {
        const tpl2 = await fetchTemplate(alt);
        results.push({
          templateName: alt,
          score: r.score,
          reason: `Detected usage score ${r.score}`,
          url: tpl2.url,
          contentSnippet: tpl2.text.split("\n").slice(0, 40).join("\n"),
        });
      } catch {
        // skip if not found
      }
    }
  }

  return results;
}

/**
 * Create MCP server
 */
const server = new Server(
  {
    name: "gitignore-recommender",
    version: "0.1.0",
  },
  {
    capabilities: {
      resources: {},
      tools: {},
      prompts: {},
    },
  }
);

/**
 * Expose the recommend_gitignore tool.
 * Optional argument:
 *  - workspacePath: string (path to analyze). Defaults to DEFAULT_WORKSPACE.
 */
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "recommend_gitignore",
        description: "Analyze a workspace and recommend .gitignore templates from github/gitignore",
        inputSchema: {
          type: "object",
          properties: {
            workspacePath: {
              type: "string",
              description: "Root path of the workspace to analyze. Defaults to the current workspace.",
            },
            maxFiles: {
              type: "number",
              description: "Maximum number of files to scan (safety limit). Default 20000",
            },
          },
          required: [],
        },
      },
      {
        name: "generate_gitignore",
        description: "Generate a .gitignore file in the workspace. You may pass `templates` to specify which github/gitignore templates to combine; otherwise top recommendations will be used.",
        inputSchema: {
          type: "object",
          properties: {
            workspacePath: {
              type: "string",
              description: "Root path of the workspace to modify. Defaults to the current workspace.",
            },
            templates: {
              type: "array",
              items: { type: "string" },
              description: "Array of template names (e.g. [\"Node\",\"Python\"]). If omitted the server will pick top recommendations.",
            },
            topN: {
              type: "number",
              description: "When templates is omitted, how many top recommendations to include (default 1).",
            },
            filename: {
              type: "string",
              description: "Filename to write (default: .gitignore)",
            },
            writeToFile: {
              type: "boolean",
              description: "Whether to write the generated file to disk (default: true). If false, the combined content is returned but not written.",
            },
            maxFiles: {
              type: "number",
              description: "Maximum number of files to scan when auto-detecting templates (safety limit). Default 20000",
            }
          },
          required: [],
        },
      }
    ],
  };
});

/**
 * Handle tool calls
 */
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  if (name === "recommend_gitignore") {
    const args: any = request.params.arguments ?? {};
    const workspacePath = String(args.workspacePath ?? DEFAULT_WORKSPACE);
    const maxFiles = Number(args.maxFiles ?? 20000);

    // perform analysis
    const analysis = await walkDir(workspacePath, maxFiles);

    // build recommendations
    const recs = await buildRecommendations({ extensions: analysis.extensions, markers: analysis.markers });

    const top = recs[0] ?? null;

    const result = {
      workspaceAnalyzed: workspacePath,
      detected: {
        topExtensions: Object.entries(analysis.extensions).sort((a,b)=>b[1]-a[1]).slice(0,10),
        markers: analysis.markers,
        totalFilesScanned: analysis.files.length,
      },
      recommendations: recs,
      topRecommendation: top,
    };

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } else if (name === "generate_gitignore") {
    const args: any = request.params.arguments ?? {};
    const workspacePath = String(args.workspacePath ?? DEFAULT_WORKSPACE);
    const maxFiles = Number(args.maxFiles ?? 20000);
    const filename = String(args.filename ?? ".gitignore");
    const writeToFileFlag = args.writeToFile === undefined ? true : Boolean(args.writeToFile);
    const templatesArg = args.templates;
    const topN = Number(args.topN ?? 1);

    // If templates not provided, auto-detect top recommendations
    let templatesToUse: string[] = [];
    if (Array.isArray(templatesArg) && templatesArg.length > 0) {
      templatesToUse = templatesArg.map(String);
    } else {
      const analysis = await walkDir(workspacePath, maxFiles);
      const recs = await buildRecommendations({ extensions: analysis.extensions, markers: analysis.markers });
      templatesToUse = recs.slice(0, topN).map(r => r.templateName);
    }

    // Fetch template contents
    const fetched: Array<{ name: string; url: string; text: string }> = [];
    for (const t of templatesToUse) {
      try {
        const tpl = await fetchTemplate(t);
        fetched.push(tpl);
      } catch {
        // ignore missing templates
      }
    }

    if (fetched.length === 0) {
      throw new Error("No templates found to generate .gitignore");
    }

    // Combine templates with headers; keep simple concatenation
    const combinedLines: string[] = [];
    for (const f of fetched) {
      combinedLines.push(`# >>> ${f.name}.gitignore (${f.url})`);
      combinedLines.push(...f.text.split("\n"));
      combinedLines.push(`# <<< end ${f.name}`);
      combinedLines.push("");
    }
    const combined = combinedLines.join("\n");

    let writtenPath: string | null = null;
    if (writeToFileFlag) {
      const target = path.join(workspacePath, filename);
      await writeFile(target, combined, { encoding: "utf8" });
      writtenPath = target;
    }

    const result = {
      workspace: workspacePath,
      templatesUsed: fetched.map(f => f.name),
      writtenPath,
      contentSnippet: combined.split("\n").slice(0, 400).join("\n")
    };

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } else {
    throw new Error("Unknown tool");
  }
});

/**
 * Start server
 */
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Server error:", err);
  process.exit(1);
});
