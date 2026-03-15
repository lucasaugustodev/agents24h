const BASE = "https://api.serverspace.com.br/api/v1";

export interface ServerSpaceNic {
  id: string;
  ip_address: string;
  bandwidth_mbps?: number;
}

export interface ServerSpaceServer {
  id: string;
  name: string;
  /** "Active" | "Creating" | "Stopped" | etc. */
  state: string;
  is_power_on: boolean;
  login: string;
  password: string;
  nics: ServerSpaceNic[];
  cpu: number;
  ram_mb: number;
  boot_volume_size_mb: number;
  location_id: string;
  image: string;
}

export interface ServerSpaceTask {
  id: string;
  is_completed: boolean;
  is_success: boolean;
  server_id?: string;
  error?: string;
}

export interface CreateServerOpts {
  name: string;
  location_id: string;
  image: string;
  cpu: number;
  ram_mb: number;
  boot_volume_size_mb: number;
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

  async createServer(opts: CreateServerOpts): Promise<ServerSpaceTask> {
    return this.request<ServerSpaceTask>("POST", "/servers", opts);
  }

  async getTask(taskId: string): Promise<ServerSpaceTask> {
    return this.request<ServerSpaceTask>("GET", `/tasks/${taskId}`);
  }

  async getServer(serverId: string): Promise<ServerSpaceServer> {
    return this.request<ServerSpaceServer>("GET", `/servers/${serverId}`);
  }

  async deleteServer(serverId: string): Promise<void> {
    await this.request<void>("DELETE", `/servers/${serverId}`);
  }

  async listServers(): Promise<ServerSpaceServer[]> {
    const data = await this.request<{ servers?: ServerSpaceServer[] } | ServerSpaceServer[]>("GET", "/servers");
    // Handle both array and wrapped object responses
    if (Array.isArray(data)) return data;
    return (data as { servers?: ServerSpaceServer[] }).servers ?? [];
  }

  async powerAction(serverId: string, power: "on" | "off" | "reboot"): Promise<void> {
    await this.request<void>("POST", `/servers/${serverId}/power`, { power });
  }

  // Legacy aliases kept for backwards compatibility
  async powerOn(serverId: string): Promise<void> {
    return this.powerAction(serverId, "on");
  }

  async powerOff(serverId: string): Promise<void> {
    return this.powerAction(serverId, "off");
  }

  async reboot(serverId: string): Promise<void> {
    return this.powerAction(serverId, "reboot");
  }

  /**
   * Wait for a creation task to complete. Returns the server_id on success.
   */
  async waitForTask(taskId: string, timeoutMs = 600_000, pollMs = 10_000): Promise<string> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const task = await this.getTask(taskId);
      if (task.is_completed) {
        if (!task.is_success) {
          throw new Error(`ServerSpace task ${taskId} failed: ${task.error ?? "unknown"}`);
        }
        if (!task.server_id) {
          throw new Error(`ServerSpace task ${taskId} completed but returned no server_id`);
        }
        return task.server_id;
      }
      await new Promise<void>((r) => setTimeout(r, pollMs));
    }
    throw new Error(`ServerSpace task ${taskId} timed out after ${timeoutMs / 1000}s`);
  }

  /**
   * Returns the first NIC IP address, or null if no NICs are present.
   */
  getPrimaryIp(server: ServerSpaceServer): string | null {
    return server.nics?.[0]?.ip_address ?? null;
  }
}
