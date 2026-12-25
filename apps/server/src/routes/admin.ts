import type { ServerHonoApp, ServerRouteDeps } from "./types.js";

export function registerAdminAndCreditRoutes(
  app: ServerHonoApp,
  deps: ServerRouteDeps,
): void {
  const { adminService, creditService } = deps;

  app.get("/api/v1/admin/overview", async (c) => {
    const overview = await adminService.getOverview(c.get("user"));
    return c.json({ overview });
  });

  app.get("/api/v1/admin/users", async (c) => {
    const users = await adminService.listUsers(c.get("user"));
    return c.json({ users });
  });

  app.patch("/api/v1/admin/users/:id", async (c) => {
    const body = await c.req.json();
    const user = await adminService.updateUser(
      c.get("user"),
      c.req.param("id"),
      body,
    );
    return c.json({ user });
  });

  app.post("/api/v1/admin/users/:id/credits", async (c) => {
    const targetUserId = c.req.param("id");
    const body = (await c.req.json()) as {
      deltaCredits?: number;
      reason?: string;
    };
    await creditService.adminAdjust({
      actor: c.get("user"),
      targetUserId,
      deltaCredits: body.deltaCredits as number,
      reason: body.reason as string,
    });
    const view = await creditService.getAccountView(targetUserId);
    return c.json(view);
  });

  app.get("/api/v1/credits", async (c) => {
    const view = await creditService.getAccountView(c.get("user").id);
    return c.json(view);
  });
}
