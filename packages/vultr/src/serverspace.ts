const BASE = "https://api.serverspace.com.br/api/v1";

export interface ServerSpaceNic {
  id: number;
  ip_address: string;
  bandwidth_mbps?: number;
  network_type?: string;
}

export interface ServerSpaceVolume {
  id: number;
  name: string;
  size_mb: number;
}

export interface ServerSpaceServer {
  id: string;
  name: string;
  state: string;
  is_power_on: boolean;
  login: string;
  password: string;
  nics: ServerSpaceNic[];
  volumes: ServerSpaceVolume[];
  cpu: number;
  ram_mb: number;
  location_id: string;
  image_id: string;
}

export interface ServerSpaceTask {
  id: string;
  is_completed: string; // "InProgress" | "Completed" | "Error"
  server_id?: string;
  location_id?: string;
  error?: string;
}

export interface CreateServerOpts {
  name: string;
  location_id: string;
  image_id: string;
  cpu: number;
  ram_mb: number;
  volumes: { name: string; size_mb: number }[];
}

export class ServerSpaceClient {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  private headers(): HeadersInit {
    return {
      "x-api-key": this.apiKey,
      "Content-Type": "application/json",
    };
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: this.headers(),
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`ServerSpace API ${method} ${path} failed (${res.status}): ${text}`);
    }
    if (res.status === 204) return undefined as T;
    return res.json() as Promise<T>;
  }

  async createServer(opts: CreateServerOpts): Promise<string> {
    const data = await this.request<{ task_id: string }>("POST", "/servers", opts);
    return data.task_id;
  }

  async getTask(taskId: string): Promise<ServerSpaceTask> {
    const data = await this.request<{ task: ServerSpaceTask }>("GET", `/tasks/${taskId}`);
    return data.task;
  }

  async getServer(serverId: string): Promise<ServerSpaceServer> {
    const data = await this.request<{ server: ServerSpaceServer }>("GET", `/servers/${serverId}`);
    return data.server;
  }

  async deleteServer(serverId: string): Promise<void> {
    await this.request<void>("DELETE", `/servers/${serverId}`);
  }

  async listServers(): Promise<ServerSpaceServer[]> {
    const data = await this.request<{ servers: ServerSpaceServer[] }>("GET", "/servers");
    return data.servers ?? [];
  }

  async powerOn(serverId: string): Promise<void> {
    await this.request<void>("POST", `/servers/${serverId}/power_on`);
  }

  async powerOff(serverId: string): Promise<void> {
    await this.request<void>("POST", `/servers/${serverId}/power_off`);
  }

  async reboot(serverId: string): Promise<void> {
    await this.request<void>("POST", `/servers/${serverId}/reboot`);
  }

  /** Wait for a creation task to complete. Returns the server_id. */
  async waitForTask(taskId: string, timeoutMs = 600_000, pollMs = 10_000): Promise<string> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const task = await this.getTask(taskId);
      if (task.is_completed === "Completed") {
        if (!task.server_id) {
          throw new Error(`ServerSpace task ${taskId} completed but returned no server_id`);
        }
        return task.server_id;
      }
      if (task.is_completed === "Error") {
        throw new Error(`ServerSpace task ${taskId} failed: ${task.error ?? "unknown"}`);
      }
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }
    throw new Error(`ServerSpace task ${taskId} timed out after ${timeoutMs / 1000}s`);
  }

  /** Returns the first NIC IP address, or null. */
  getPrimaryIp(server: ServerSpaceServer): string | null {
    return server.nics?.[0]?.ip_address ?? null;
  }
}
