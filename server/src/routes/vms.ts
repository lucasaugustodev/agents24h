import { Router } from "express";
import { eq } from "drizzle-orm";
import { requireAuth } from "../middleware/auth.js";
import { notFound } from "../middleware/error-handler.js";
import { vms } from "@hiveclip/db";
import { VultrClient, ServerSpaceClient } from "@hiveclip/vultr";
import type { Db } from "../app.js";
import type { Provisioner } from "../provisioner.js";

const VULTR_API_KEY = process.env.VULTR_API_KEY || "";
const SERVERSPACE_API_KEY = process.env.SERVERSPACE_API_KEY || "";

// Vultr defaults
const WINDOWS_OS_ID = 501;
const DEFAULT_REGION = "sao";
const WINDOWS_PLAN = "vc2-2c-4gb";
const STARTUP_SCRIPT_ID = "d2f602f1-11fa-4cf2-bc4f-e90998926898";

// ServerSpace defaults (from API spec: location_id "br", image "Windows-Server 2022-X64")
const SS_LOCATION = process.env.SS_LOCATION_ID || "br";
const SS_IMAGE    = process.env.SS_IMAGE       || "Windows-Server 2022-X64";
const SS_CPU = 2;
const SS_RAM = 4096;
const SS_DISK = 25600;

const vultr = new VultrClient(VULTR_API_KEY);
const serverspace = new ServerSpaceClient(SERVERSPACE_API_KEY);

export function createVmsRouter(db: Db, provisioner: Provisioner) {
  const router = Router();

  router.get("/boards/:boardId/vm", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) {
      res.status(404).json({ error: "No VM provisioned yet" });
      return;
    }
    // Refresh status from provider
    if (vm.provider === "serverspace" && vm.serverspaceServerId) {
      try {
        const server = await serverspace.getServer(vm.serverspaceServerId);
        const ip = serverspace.getPrimaryIp(server);
        await db.update(vms).set({
          ipAddress: ip || vm.ipAddress,
          vultrStatus: server.state,
          powerStatus: server.is_power_on ? "running" : "stopped",
          serverStatus: server.state === "Active" ? "ok" : "pending",
          updatedAt: new Date(),
        }).where(eq(vms.id, vm.id));
        vm.ipAddress = ip || vm.ipAddress;
        vm.vultrStatus = server.state;
        vm.powerStatus = server.is_power_on ? "running" : "stopped";
        vm.serverStatus = server.state === "Active" ? "ok" : "pending";
      } catch { /* use cached */ }
    } else if (vm.vultrInstanceId) {
      try {
        const instance = await vultr.getInstance(vm.vultrInstanceId);
        await db.update(vms).set({
          ipAddress: instance.main_ip !== "0.0.0.0" ? instance.main_ip : vm.ipAddress,
          vultrStatus: instance.status,
          powerStatus: instance.power_status,
          serverStatus: instance.server_status,
          updatedAt: new Date(),
        }).where(eq(vms.id, vm.id));
        vm.ipAddress = instance.main_ip !== "0.0.0.0" ? instance.main_ip : vm.ipAddress;
        vm.vultrStatus = instance.status;
        vm.powerStatus = instance.power_status;
        vm.serverStatus = instance.server_status;
      } catch { /* use cached */ }
    }
    res.json(vm);
  });

  // Provision a VM. Provider is determined by (in priority order):
  //   1. req.body.provider (explicit from caller)
  //   2. VM_PROVIDER environment variable
  //   3. "vultr" (default)
  router.post("/boards/:boardId/vm/provision", requireAuth, async (req, res) => {
    const boardId = req.params.boardId as string;
    const provider = (req.body?.provider as string) || process.env.VM_PROVIDER || "vultr";

    const existing = await db.select().from(vms).where(eq(vms.boardId, boardId)).limit(1);
    if (existing.length > 0) {
      res.status(409).json({ error: "VM already provisioned for this board" });
      return;
    }

    try {
      if (provider === "serverspace") {
        // ServerSpace flow
        const name = `hiveclip-${boardId.slice(0, 8)}`;
        console.log(`[Routes] Creating ServerSpace VM: ${name}`);
        const taskId = await serverspace.createServer({
          name,
          location_id: SS_LOCATION,
          image_id: SS_IMAGE,
          cpu: SS_CPU,
          ram_mb: SS_RAM,
          volumes: [{ name: "boot", size_mb: SS_DISK }],
        });

        // Wait for task to complete to get server_id
        const serverId = await serverspace.waitForTask(taskId, 600_000);
        const server = await serverspace.getServer(serverId);
        const ip = serverspace.getPrimaryIp(server);

        const [vm] = await db.insert(vms).values({
          boardId,
          provider: "serverspace",
          serverspaceServerId: serverId,
          region: SS_LOCATION,
          plan: `${SS_CPU}cpu-${SS_RAM}mb`,
          os: SS_IMAGE,
          hostname: name,
          ipAddress: ip,
          adminPassword: server.password,
          vultrStatus: server.state,
          powerStatus: server.is_power_on ? "running" : "stopped",
          serverStatus: server.state === "Active" ? "ok" : "pending",
        }).returning();

        provisioner.enqueue({
          vmId: vm.id,
          boardId,
          vultrInstanceId: serverId, // legacy field name
          provider: "serverspace",
          serverspaceServerId: serverId,
        });

        res.status(202).json({ message: "VM provisioning started (ServerSpace)", vm });
      } else {
        // Vultr flow (original)
        const instance = await vultr.createInstance({
          label: `hiveclip-${boardId.slice(0, 8)}`,
          region: DEFAULT_REGION,
          plan: WINDOWS_PLAN,
          os_id: WINDOWS_OS_ID,
          hostname: `hc-${boardId.slice(0, 8)}`,
          script_id: STARTUP_SCRIPT_ID,
        });

        const [vm] = await db.insert(vms).values({
          boardId,
          provider: "vultr",
          vultrInstanceId: instance.id,
          region: DEFAULT_REGION,
          plan: WINDOWS_PLAN,
          os: "Windows 2022 Standard",
          hostname: instance.label,
          adminPassword: instance.default_password,
          vultrStatus: instance.status,
          powerStatus: instance.power_status,
          serverStatus: instance.server_status,
        }).returning();

        provisioner.enqueue({
          vmId: vm.id,
          boardId,
          vultrInstanceId: instance.id,
          provider: "vultr",
        });

        res.status(202).json({ message: "VM provisioning started (Vultr)", vm });
      }
    } catch (err: any) {
      console.error(`[Routes] Provision error:`, err.message);
      res.status(502).json({ error: `Provisioning failed: ${err.message}` });
    }
  });

  router.post("/boards/:boardId/vm/start", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) throw notFound("No VM for this board");
    try {
      if (vm.provider === "serverspace" && vm.serverspaceServerId) {
        await serverspace.powerOn(vm.serverspaceServerId);
      } else if (vm.vultrInstanceId) {
        await vultr.startInstance(vm.vultrInstanceId);
      }
      res.json({ message: "VM starting" });
    } catch (err: any) {
      res.status(502).json({ error: `Start failed: ${err.message}` });
    }
  });

  router.post("/boards/:boardId/vm/stop", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) throw notFound("No VM for this board");
    try {
      if (vm.provider === "serverspace" && vm.serverspaceServerId) {
        await serverspace.powerOff(vm.serverspaceServerId);
      } else if (vm.vultrInstanceId) {
        await vultr.stopInstance(vm.vultrInstanceId);
      }
      res.json({ message: "VM stopping" });
    } catch (err: any) {
      res.status(502).json({ error: `Stop failed: ${err.message}` });
    }
  });

  router.post("/boards/:boardId/vm/reboot", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) throw notFound("No VM for this board");
    try {
      if (vm.provider === "serverspace" && vm.serverspaceServerId) {
        await serverspace.reboot(vm.serverspaceServerId);
      } else if (vm.vultrInstanceId) {
        await vultr.rebootInstance(vm.vultrInstanceId);
      }
      res.json({ message: "VM rebooting" });
    } catch (err: any) {
      res.status(502).json({ error: `Reboot failed: ${err.message}` });
    }
  });

  router.delete("/boards/:boardId/vm", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) throw notFound("No VM for this board");
    try {
      if (vm.provider === "serverspace" && vm.serverspaceServerId) {
        await serverspace.deleteServer(vm.serverspaceServerId);
      } else if (vm.vultrInstanceId) {
        await vultr.deleteInstance(vm.vultrInstanceId);
      }
      await db.delete(vms).where(eq(vms.id, vm.id));
      res.status(204).end();
    } catch (err: any) {
      res.status(502).json({ error: `Delete failed: ${err.message}` });
    }
  });

  router.post("/boards/:boardId/vm/reprovision", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) {
      res.status(404).json({ error: "No VM for this board" });
      return;
    }
    provisioner.enqueue({
      vmId: vm.id,
      boardId: req.params.boardId as string,
      vultrInstanceId: vm.vultrInstanceId || vm.serverspaceServerId || "",
      provider: (vm.provider as "vultr" | "serverspace") || "vultr",
      serverspaceServerId: vm.serverspaceServerId || undefined,
    });
    res.json({ message: "Re-provisioning started", vmId: vm.id });
  });

  router.post("/boards/:boardId/vm/mark-ready", requireAuth, async (req, res) => {
    const [vm] = await db.select().from(vms).where(eq(vms.boardId, req.params.boardId as string)).limit(1);
    if (!vm) {
      res.status(404).json({ error: "No VM for this board" });
      return;
    }
    await db.update(vms).set({
      provisioningStep: "ready",
      provisioningProgress: 12,
      vncHealthy: true,
      vncPort: 5900,
      updatedAt: new Date(),
    }).where(eq(vms.id, vm.id));
    const { boards } = await import("@hiveclip/db");
    await db.update(boards).set({ status: "running", updatedAt: new Date() }).where(eq(boards.id, req.params.boardId as string));
    res.json({ message: "VM marked as ready" });
  });

  router.post("/boards/:boardId/vm/link", requireAuth, async (req, res) => {
    const boardId = req.params.boardId as string;
    const { vultrInstanceId } = req.body;
    if (!vultrInstanceId) {
      res.status(400).json({ error: "vultrInstanceId required" });
      return;
    }
    try {
      const instance = await vultr.getInstance(vultrInstanceId);
      const [vm] = await db.insert(vms).values({
        boardId,
        provider: "vultr",
        vultrInstanceId: instance.id,
        region: instance.region,
        plan: instance.plan,
        os: instance.os,
        hostname: instance.label,
        ipAddress: instance.main_ip !== "0.0.0.0" ? instance.main_ip : null,
        adminPassword: instance.default_password,
        vultrStatus: instance.status,
        powerStatus: instance.power_status,
        serverStatus: instance.server_status,
      }).returning();
      res.status(201).json(vm);
    } catch (err: any) {
      res.status(502).json({ error: `Link failed: ${err.message}` });
    }
  });

  return router;
}
