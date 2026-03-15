import { eq } from "drizzle-orm";
import { vms } from "@hiveclip/db";
import { VultrClient, ServerSpaceClient } from "@hiveclip/vultr";
import { spawn } from "node:child_process";
import path from "node:path";
import net from "node:net";
import { fileURLToPath } from "node:url";
import type { Db } from "./app.js";

function runPython(args: string[], env: Record<string, string>, timeout: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("python", args, {
      env: { ...process.env, ...env },
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Python exited with code ${code}: ${stderr.slice(0, 1000)}`));
    });
    child.on("error", reject);
  });
}

function runBash(script: string, args: string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [script, ...args], {
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`Bash exited with code ${code}: ${stderr.slice(0, 1000)}`));
    });
    child.on("error", reject);
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INSTALL_SCRIPT = path.resolve(__dirname, "../../scripts/provision-vm.py");
const FIREWALL_SCRIPT = path.resolve(__dirname, "../../scripts/disable-firewall-rdp.sh");

const POLL_INTERVAL = 15_000;
const MAX_WAIT = 15 * 60_000;

export interface ProvisionJob {
  vmId: string;
  boardId: string;
  vultrInstanceId: string;
  provider?: "vultr" | "serverspace";
  serverspaceServerId?: string;
}

export type Provisioner = ReturnType<typeof startProvisioningWorker>;

const activeJobs = new Map<string, NodeJS.Timeout>();

export function startProvisioningWorker(db: Db) {
  const vultr = new VultrClient(process.env.VULTR_API_KEY || "");
  const serverspace = new ServerSpaceClient(process.env.SERVERSPACE_API_KEY || "");

  async function updateVmStatus(vmId: string, step: string, progress: number, extra?: Record<string, unknown>) {
    await db.update(vms).set({
      provisioningStep: step,
      provisioningProgress: progress,
      updatedAt: new Date(),
      ...extra,
    }).where(eq(vms.id, vmId));
  }

  // ─── Vultr provisioning (original flow) ───
  async function processVultrJob(job: ProvisionJob) {
    const { vmId, boardId, vultrInstanceId } = job;
    const startTime = Date.now();

    console.log(`[Provisioner:Vultr] Starting for board ${boardId.slice(0, 8)}, VM ${vultrInstanceId.slice(0, 8)}`);

    // Step 1: Wait for VM to boot
    await updateVmStatus(vmId, "wait_boot", 1);
    let instance;
    while (Date.now() - startTime < MAX_WAIT) {
      try {
        instance = await vultr.getInstance(vultrInstanceId);
        await db.update(vms).set({
          ipAddress: instance.main_ip !== "0.0.0.0" ? instance.main_ip : null,
          vultrStatus: instance.status,
          powerStatus: instance.power_status,
          serverStatus: instance.server_status,
          updatedAt: new Date(),
        }).where(eq(vms.id, vmId));

        if (instance.status === "active" && instance.server_status === "ok" && instance.main_ip !== "0.0.0.0") {
          console.log(`[Provisioner:Vultr] VM ready at ${instance.main_ip}`);
          break;
        }
      } catch (err: any) {
        console.error(`[Provisioner:Vultr] Poll error:`, err.message);
      }
      await sleep(POLL_INTERVAL);
    }

    if (!instance || instance.server_status !== "ok") {
      await updateVmStatus(vmId, "error", 1, { vultrStatus: "timeout" });
      return;
    }

    const vmIp = instance.main_ip;
    let vmPass = instance.default_password;
    if (!vmPass) {
      const [dbVm] = await db.select().from(vms).where(eq(vms.id, vmId)).limit(1);
      vmPass = dbVm?.adminPassword || "";
    }

    await doWinrmAndInstall(vmId, boardId, vmIp, vmPass);
  }

  // ─── ServerSpace provisioning (new flow with RDP firewall disable) ───
  async function processServerSpaceJob(job: ProvisionJob) {
    const { vmId, boardId, serverspaceServerId } = job;
    if (!serverspaceServerId) {
      await updateVmStatus(vmId, "error", 0);
      return;
    }

    console.log(`[Provisioner:SS] Starting for board ${boardId.slice(0, 8)}, server ${serverspaceServerId}`);

    // Step 1: Wait for server to become Active
    await updateVmStatus(vmId, "wait_boot", 1);
    let server;
    const startTime = Date.now();
    while (Date.now() - startTime < MAX_WAIT) {
      try {
        server = await serverspace.getServer(serverspaceServerId);
        const ip = serverspace.getPrimaryIp(server);
        await db.update(vms).set({
          ipAddress: ip,
          vultrStatus: server.state,
          powerStatus: server.is_power_on ? "running" : "stopped",
          serverStatus: server.state === "Active" ? "ok" : "pending",
          adminPassword: server.password,
          updatedAt: new Date(),
        }).where(eq(vms.id, vmId));

        if (server.state === "Active" && ip) {
          console.log(`[Provisioner:SS] Server active at ${ip}`);
          break;
        }
      } catch (err: any) {
        console.error(`[Provisioner:SS] Poll error:`, err.message);
      }
      await sleep(POLL_INTERVAL);
    }

    if (!server || server.state !== "Active") {
      await updateVmStatus(vmId, "error", 1, { vultrStatus: "timeout" });
      return;
    }

    const vmIp = serverspace.getPrimaryIp(server)!;
    const vmPass = server.password;

    // Step 2: Disable Windows Firewall via RDP (ServerSpace only exposes 3389 initially)
    await updateVmStatus(vmId, "disable_firewall", 2);
    console.log(`[Provisioner:SS] Disabling firewall via RDP on ${vmIp}...`);
    try {
      const { stdout, stderr } = await runBash(FIREWALL_SCRIPT, [vmIp, server.login || "Administrator", vmPass], 300_000);
      console.log(`[Provisioner:SS] Firewall script output:`, stdout.slice(-500));
      if (stderr) console.warn(`[Provisioner:SS] Firewall stderr:`, stderr.slice(-300));
    } catch (err: any) {
      console.error(`[Provisioner:SS] Firewall disable failed:`, err.message?.slice(0, 500));
      // Continue anyway - WinRM check will catch if it didn't work
    }

    await doWinrmAndInstall(vmId, boardId, vmIp, vmPass);
  }

  // ─── Common: WinRM wait + install software ───
  async function doWinrmAndInstall(vmId: string, boardId: string, vmIp: string, vmPass: string) {
    // Wait for WinRM
    await updateVmStatus(vmId, "wait_winrm", 3);
    console.log(`[Provisioner] Waiting for WinRM on ${vmIp}...`);
    let winrmReady = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        console.log(`[Provisioner] WinRM attempt ${attempt + 1}/40 on ${vmIp}...`);
        const { stdout } = await runPython([
          "-c",
          `import os,winrm; s=winrm.Session(os.environ['VM_IP'],auth=('Administrator',os.environ['VM_PASS']),transport='ntlm'); r=s.run_cmd('hostname'); print(r.std_out.decode().strip())`,
        ], { VM_IP: vmIp, VM_PASS: vmPass }, 60_000);
        const hostname = stdout.trim();
        if (hostname) {
          if (hostname.toLowerCase() === "guest") {
            console.log(`[Provisioner] Hostname "guest" — VM still configuring...`);
            await sleep(15_000);
            continue;
          }
          console.log(`[Provisioner] WinRM ready, hostname: ${hostname}`);
          winrmReady = true;
          break;
        }
      } catch (err: any) {
        console.log(`[Provisioner] WinRM attempt ${attempt + 1} failed: ${err.message?.slice(0, 100)}`);
      }
      await sleep(15_000);
    }

    if (!winrmReady) {
      console.error(`[Provisioner] WinRM not available on ${vmIp}`);
      await updateVmStatus(vmId, "error", 3, { vultrStatus: "winrm_timeout" });
      return;
    }

    // Stabilization delay
    console.log(`[Provisioner] Waiting 30s for stabilization...`);
    await sleep(30_000);

    // Install software
    await updateVmStatus(vmId, "install_software", 6);
    let installOk = false;
    for (let attempt = 1; attempt <= 3; attempt++) {
      console.log(`[Provisioner] Install attempt ${attempt}/3 on ${vmIp}...`);
      const installStart = Date.now();
      try {
        const { stdout, stderr } = await runPython([INSTALL_SCRIPT], { VM_IP: vmIp, VM_PASS: vmPass }, 1_200_000);
        const elapsed = ((Date.now() - installStart) / 1000).toFixed(0);
        console.log(`[Provisioner] Install completed in ${elapsed}s`);
        console.log(`[Provisioner] Install output (last 800):`, stdout.slice(-800));
        if (stderr && !stderr.includes("CLIXML")) {
          console.warn(`[Provisioner] Install stderr:`, stderr.slice(-500));
        }
        installOk = true;
        break;
      } catch (err: any) {
        const elapsed = ((Date.now() - installStart) / 1000).toFixed(0);
        console.error(`[Provisioner] Install attempt ${attempt} FAILED after ${elapsed}s:`, err.message?.slice(0, 2000));
        if (attempt < 3) {
          console.log(`[Provisioner] Waiting 30s before retry...`);
          await sleep(30_000);
        }
      }
    }
    if (!installOk) {
      await updateVmStatus(vmId, "error", 6);
      return;
    }

    // Verify VNC
    await updateVmStatus(vmId, "health_check", 10);
    const vncOk = await checkPort(vmIp, 5900, 30_000);
    if (!vncOk) {
      console.error(`[Provisioner] VNC port not open on ${vmIp}`);
      await updateVmStatus(vmId, "error", 10);
      return;
    }

    // Done
    await updateVmStatus(vmId, "ready", 12, {
      vncHealthy: true,
      vncPort: 5900,
      adminPassword: vmPass,
    });

    const { boards } = await import("@hiveclip/db");
    await db.update(boards).set({ status: "running", updatedAt: new Date() }).where(eq(boards.id, boardId));

    console.log(`[Provisioner] Board ${boardId.slice(0, 8)} fully provisioned! VNC ready at ${vmIp}:5900`);
    activeJobs.delete(boardId);
  }

  function enqueue(job: ProvisionJob) {
    if (activeJobs.has(job.boardId)) return;
    activeJobs.set(job.boardId, setTimeout(() => {}, 0));
    const runner = job.provider === "serverspace" ? processServerSpaceJob(job) : processVultrJob(job);
    runner.catch((err) => {
      console.error(`[Provisioner] Unexpected error:`, err);
      activeJobs.delete(job.boardId);
    });
  }

  return { enqueue, serverspace };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function checkPort(host: string, port: number, timeout: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = new net.Socket();
    s.setTimeout(timeout);
    s.connect(port, host, () => { s.destroy(); resolve(true); });
    s.on("timeout", () => { s.destroy(); resolve(false); });
    s.on("error", () => { s.destroy(); resolve(false); });
  });
}
