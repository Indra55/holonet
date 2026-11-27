import { execFileSync, execSync } from "child_process";
import { existsSync, writeFileSync, unlinkSync } from "fs";


type LogFn = (message: string) => Promise<void>;

export interface DeployConfig {
  deploymentId: string;
  serviceId: string;
  subdomain: string;
  runtime: "node" | "python" | "go" | "static" | "next" | "react";
  envVars: Record<string, string>;
}

const HOLONET_DOMAIN = process.env.HOLONET_DOMAIN ?? "hitanshu.xyz";
const ROUTE_HELPER = process.env.HOLONET_ROUTE_HELPER;

const RUNTIME_PORTS: Record<string, number> = {
  node: 3000,
  python: 8000,
  go: 8080,
  static: 80,
  next: 3000,
  react: 80,
};

function exec(cmd: string): string {
  return execSync(cmd, {
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 60_000,
  }).trim();
}

function execSafe(cmd: string): string | null {
  try {
    return exec(cmd);
  } catch {
    return null;
  }
}

function docker(args: string[]): string {
  return execFileSync("docker", args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  }).trim();
}

function hasContainer(name: string): boolean {
  try {
    return Boolean(docker(["inspect", "--format", "{{.Id}}", name]));
  } catch {
    return false;
  }
}

const CONTAINER_PREFIX = "holonet-";

function containerName(subdomain: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(subdomain)) {
    throw new Error("Invalid deployment subdomain");
  }
  return `${CONTAINER_PREFIX}${subdomain}`;
}

export async function stopContainer(
  subdomain: string,
  log?: LogFn
): Promise<void> {
  const name = containerName(subdomain);

  const existing = execSafe(`docker inspect --format '{{.State.Status}}' ${name}`);
  if (!existing) return;

  await log?.(`Stopping existing container: ${name}`);
  execSafe(`docker stop ${name}`);
  execSafe(`docker rm -f ${name}`);
  await log?.(`Removed container: ${name}`);
}

export async function deployContainer(
  config: DeployConfig,
  imageName: string,
  log: LogFn
): Promise<string> {
  const { subdomain, runtime, envVars } = config;
  const name = containerName(subdomain);

  const candidate = `${name}_candidate`;
  const retired = `${name}_retired`;
  const containerPort = RUNTIME_PORTS[runtime] ?? 3000;
  const args = [
    "run", "-d", "--name", candidate, "-p", `127.0.0.1::${containerPort}`,
    "--restart", "unless-stopped", "--memory", "512m", "--cpus", "0.5",
  ];
  for (const [key, value] of Object.entries(envVars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== "string" || value.includes("\0")) {
      throw new Error("Invalid container environment variable");
    }
    args.push("-e", `${key}=${value}`);
  }

  if (hasContainer(retired)) {
    if (hasContainer(name)) docker(["rm", "-f", retired]);
    else docker(["rename", retired, name]);
  }
  if (hasContainer(candidate)) docker(["rm", "-f", candidate]);

  let replaced = false;
  let activated = false;
  try {
    await log(`Starting candidate container for ${name}`);
    try {
      docker([...args, imageName]);
    } catch {
      throw new Error("Docker could not start the candidate container");
    }
    const mapping = docker(["port", candidate, `${containerPort}/tcp`]);
    const hostPort = Number(/^127\.0\.0\.1:(\d+)$/.exec(mapping)?.[1]);
    if (!hostPort) throw new Error("Docker did not publish a loopback port");
    await waitForContainer(candidate, hostPort);

    if (hasContainer(name)) {
      docker(["rename", name, retired]);
      replaced = true;
    }
    docker(["rename", candidate, name]);
    activated = true;
    await configureNginx(subdomain, hostPort, log);
  } catch (error) {
    const failed = activated ? name : candidate;
    if (hasContainer(failed)) docker(["rm", "-f", failed]);
    if (replaced) docker(["rename", retired, name]);
    throw error;
  }

  if (replaced && hasContainer(retired)) {
    try {
      docker(["rm", "-f", retired]);
    } catch (error) {
      console.warn(`[deployer] Could not remove retired container ${retired}`, error);
    }
  }
  return `https://${subdomain}.${HOLONET_DOMAIN}`;
}

async function waitForContainer(name: string, port: number): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = docker(["inspect", "--format", "{{.State.Status}}", name]);
    if (status === "exited" || status === "dead") {
      throw new Error(`Container exited before serving HTTP (status: ${status})`);
    }
    if (status === "running") {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, {
          redirect: "manual",
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.status < 500) return;
      } catch {
        // A running container may still be starting its HTTP server.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Container did not start serving HTTP");
}

const NGINX_SITES_DIR = "/etc/nginx/sites-available";
const NGINX_ENABLED_DIR = "/etc/nginx/sites-enabled";

async function configureNginx(
  subdomain: string,
  port: number,
  log: LogFn
): Promise<void> {
  if (ROUTE_HELPER) {
    await log(`Registering ${subdomain}.${HOLONET_DOMAIN} on loopback port ${port}`);
    execFileSync("sudo", ["-n", ROUTE_HELPER, "set", subdomain, String(port)]);
    return;
  }
  const confName = `holonet-${subdomain}`;
  const confPath = `${NGINX_SITES_DIR}/${confName}`;
  const enabledPath = `${NGINX_ENABLED_DIR}/${confName}`;

  const sslCertPath = `/etc/letsencrypt/live/${HOLONET_DOMAIN}/fullchain.pem`;
  const sslKeyPath = `/etc/letsencrypt/live/${HOLONET_DOMAIN}/privkey.pem`;
  
  const hasSsl = existsSync(sslCertPath) && existsSync(sslKeyPath);

  const config = hasSsl ? `
# Auto-generated by Holonet Deployer — do not edit manually
server {
    listen 80;
    server_name ${subdomain}.${HOLONET_DOMAIN};
    return 301 https://$host$request_uri;
}
server {
    listen 443 ssl;
    ssl_certificate ${sslCertPath};
    ssl_certificate_key ${sslKeyPath};
    server_name ${subdomain}.${HOLONET_DOMAIN};

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_connect_timeout 60s;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    location /_holonet/health {
        return 200 '{"status":"ok","subdomain":"${subdomain}","port":${port}}';
        add_header Content-Type application/json;
    }
}` : ` 
# Auto-generated by Holonet Deployer — do not edit manually
server {
    listen 80;
    server_name ${subdomain}.${HOLONET_DOMAIN};

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_connect_timeout 60s;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }

    location /_holonet/health {
        return 200 '{"status":"ok","subdomain":"${subdomain}","port":${port}}';
        add_header Content-Type application/json;
    }
}`;

  await log(`Configuring Nginx for ${subdomain}.${HOLONET_DOMAIN} → port ${port}`);

  writeFileSync(`/tmp/nginx-${confName}`, config, "utf-8");
  exec(`sudo cp /tmp/nginx-${confName} ${confPath}`);
  exec(`sudo ln -sf ${confPath} ${enabledPath}`);

  exec(`sudo nginx -t`);
  exec(`sudo systemctl reload nginx`);

  await log(`Nginx configured and reloaded`);
}

export async function removeNginxConfig(subdomain: string): Promise<void> {
  containerName(subdomain);
  if (ROUTE_HELPER) {
    execFileSync("sudo", ["-n", ROUTE_HELPER, "remove", subdomain]);
    return;
  }
  const confName = `holonet-${subdomain}`;
  const confPath = `${NGINX_SITES_DIR}/${confName}`;
  const enabledPath = `${NGINX_ENABLED_DIR}/${confName}`;

  try {
    if (existsSync(enabledPath)) {
      try { unlinkSync(enabledPath); } catch {}
    }
  } catch {}

  execSafe(`sudo rm -f ${confPath}`);
  execSafe(`sudo rm -f ${enabledPath}`);
  execSafe(`sudo systemctl reload nginx`);
}

export function getContainerInfo(
  subdomain: string
): { running: boolean; port: number | null; containerId: string | null } {
  const name = containerName(subdomain);

  const status = execSafe(`docker inspect --format '{{.State.Status}}' ${name}`);
  if (!status || status !== "running") {
    return { running: false, port: null, containerId: null };
  }

  const containerId = execSafe(
    `docker inspect --format '{{.Id}}' ${name}`
  );

  const portMapping = execSafe(
    `docker port ${name} | head -1 | grep -oP '\\d+$'`
  );
  const port = portMapping ? parseInt(portMapping, 10) : null;

  return {
    running: true,
    port,
    containerId: containerId?.slice(0, 12) ?? null,
  };
}
