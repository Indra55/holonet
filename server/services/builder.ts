import { execFile } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync, rmSync } from "fs";
import { promisify } from "util";
import * as path from "path";

export type Runtime = "node" | "python" | "go" | "static" | "next" | "react";

export interface BuildConfig {
  deploymentId: string;
  serviceId: string;
  repoUrl: string;
  branch: string;
  rootDirectory: string;
  runtime: Runtime;
  buildCmd: string;
  startCmd: string;
  subdomain: string;
  envVars: Record<string, string>;
}

export interface BuildResult {
  imageName: string;
  workDir: string;
}

const ECR_REGISTRY = process.env.ECR_REGISTRY ?? "";
const ECR_REPOSITORY = process.env.ECR_REPOSITORY ?? "holonet";
const BUILDS_DIR = process.env.BUILDS_DIR ?? "/tmp/builds";

type LogFn = (message: string) => Promise<void>;

const run = promisify(execFile);
const buildOptions = { timeout: 900_000, maxBuffer: 8 * 1024 * 1024 };

export function isValidGitUrl(url: unknown): url is string {
  return typeof url === "string" &&
    /^https:\/\/(github\.com|gitlab\.com|bitbucket\.org)\/[\w.-]+(?:\/[\w.-]+)+\/?$/i.test(url);
}

async function cloneRepo(config: BuildConfig, workDir: string, log: LogFn): Promise<string> {
  if (!isValidGitUrl(config.repoUrl)) throw new Error("Invalid HTTPS repository URL");
  const checkout = path.join(workDir, "repo");
  await log(`Cloning ${config.repoUrl} (branch: ${config.branch})...`);
  await run("git", ["clone", "--branch", config.branch, "--depth", "1", "--", config.repoUrl, checkout], {
    ...buildOptions,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

  let context: string;
  try {
    context = realpathSync(path.join(checkout, config.rootDirectory || "/"));
  } catch {
    throw new Error(`Root directory "${config.rootDirectory}" not found in repository`);
  }
  const relative = path.relative(realpathSync(checkout), context);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || !statSync(context).isDirectory()) {
    throw new Error("Build root must be a directory inside the repository");
  }

  rmSync(path.join(checkout, ".git"), { recursive: true, force: true });
  await log("Repository cloned successfully");
  return context;
}

function shellCommand(command: string): string {
  return JSON.stringify(["sh", "-c", command]);
}

function generateDockerfile(
  runtime: Runtime,
  buildCmd: string,
  startCmd: string
): string {
  switch (runtime) {
    case "node": {
      const nodeBuild = (!buildCmd || buildCmd === "npm run build" || buildCmd === "npm install && npm run build")
        ? "npm run build --if-present"
        : buildCmd;
      return `
FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN ${shellCommand(nodeBuild)}

FROM node:20-alpine
WORKDIR /app
COPY --from=builder /app .
EXPOSE 3000
CMD ${startCmd ? shellCommand(startCmd) : `["npm", "start"]`}
`.trim();
    }

    case "python":
      return `
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
${buildCmd && buildCmd !== "pip install -r requirements.txt" ? `RUN ${shellCommand(buildCmd)}` : ""}
EXPOSE 8000
CMD ${startCmd ? shellCommand(startCmd) : `["python", "app.py"]`}
`.trim();

    case "go":
      return `
FROM golang:1.23-alpine AS builder
WORKDIR /app
COPY go.* ./
RUN go mod download
COPY . .
${buildCmd ? `RUN ${shellCommand(buildCmd)}` : "RUN CGO_ENABLED=0 go build -o app ."}

FROM alpine:3.19
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=builder /app/app .
EXPOSE 8080
CMD ${startCmd ? shellCommand(startCmd) : `["./app"]`}
`.trim();

    case "static":
      return `
FROM alpine:latest AS builder
WORKDIR /app
COPY . .
${buildCmd ? `RUN ${shellCommand(buildCmd)}` : "RUN echo 'No build needed'"}

FROM nginx:alpine
COPY --from=builder /app/ /usr/share/nginx/html/
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`.trim();

    case "next": {
      const nodeBuild = buildCmd || "npm run build";
      return `
FROM node:20-alpine AS builder
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN ${shellCommand(nodeBuild)}

FROM node:20-alpine
WORKDIR /app
COPY --from=builder /app .
EXPOSE 3000
CMD ${startCmd ? shellCommand(startCmd) : `["npm", "start"]`}
`.trim();
    }

    case "react": {
      const reactBuild = buildCmd || "npm run build";
      return `
FROM node:20-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN ${shellCommand(reactBuild)}
RUN mkdir -p /output && if [ -d dist ]; then cp -R dist/. /output/; elif [ -d build ]; then cp -R build/. /output/; else cp -R out/. /output/; fi

FROM nginx:alpine
COPY --from=builder /output /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`.trim();
    }

    default:
      throw new Error(`Unsupported runtime: ${runtime}`);
  }
}

export async function buildAndPush(config: BuildConfig, log: LogFn): Promise<string> {
  mkdirSync(BUILDS_DIR, { recursive: true });
  const workDir = mkdtempSync(path.resolve(BUILDS_DIR, "build-"));
  try {
    const context = await cloneRepo(config, workDir, log);
    const imageName = ECR_REGISTRY
      ? `${ECR_REGISTRY}/${ECR_REPOSITORY}:${config.subdomain}-${config.deploymentId.slice(0, 8)}`
      : `holonet/${config.subdomain}:${config.deploymentId.slice(0, 8)}`;
    const dockerfile = path.join(workDir, "Dockerfile");
    writeFileSync(dockerfile, generateDockerfile(config.runtime, config.buildCmd, config.startCmd));

    const args = ["build", "-f", dockerfile, "-t", imageName];
    for (const [name, value] of Object.entries(config.envVars)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string" || value.includes("\0")) {
        throw new Error("Invalid build environment variable");
      }
      args.push("--build-arg", `${name}=${value}`);
    }

    await log(`Building Docker image: ${imageName}`);
    try {
      await run("docker", [...args, context], buildOptions);
    } catch {
      // The command line contains build arguments. Keep their values out of deployment logs.
      throw new Error(`Docker image build failed for runtime ${config.runtime}`);
    }
    await log("Docker image built successfully");
    return imageName;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
