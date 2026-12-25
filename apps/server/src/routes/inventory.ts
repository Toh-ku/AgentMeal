import type { ServerHonoApp, ServerRouteDeps } from "./types.js";

export function registerDomainResourceRoutes(
  app: ServerHonoApp,
  deps: ServerRouteDeps,
): void {
  const { buildTenantServices, enforceRateLimit, reminderTestRateLimitCfg } =
    deps;

  app.get("/api/v1/inventory", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const items = await tenant.inventoryService.list({
      query: query.query || undefined,
      category: query.category || undefined,
      location:
        (query.location as "fridge" | "freezer" | "pantry") || undefined,
      status:
        (query.status as "active" | "low" | "consumed" | "discarded") ||
        undefined,
      expiringWithinDays:
        query.expiringWithinDays !== undefined
          ? Number(query.expiringWithinDays)
          : undefined,
    });
    return c.json({ items });
  });

  app.post("/api/v1/inventory", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.inventoryService.create(body);
    return c.json({ item }, 201);
  });

  app.patch("/api/v1/inventory/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.inventoryService.update(c.req.param("id"), body);
    return c.json({ item });
  });

  app.delete("/api/v1/inventory/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.inventoryService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/shopping-list", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const items = await tenant.shoppingListService.list({
      status:
        (query.status as "pending" | "purchased" | "cancelled") || undefined,
      query: query.query || undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return c.json({ items });
  });

  app.post("/api/v1/shopping-list", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.shoppingListService.add(body, "user");
    return c.json(result, result.merged ? 200 : 201);
  });

  app.post("/api/v1/shopping-list/clear-purchased", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const result = await tenant.shoppingListService.clearPurchased();
    return c.json(result);
  });

  app.patch("/api/v1/shopping-list/:id", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const item = await tenant.shoppingListService.update(
      c.req.param("id"),
      body,
    );
    return c.json({ item });
  });

  app.delete("/api/v1/shopping-list/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.shoppingListService.remove(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.get("/api/v1/profile", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const profile = await tenant.profileService.get();
    return c.json({ profile });
  });

  app.put("/api/v1/profile", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const profile = await tenant.profileService.update(body);
    return c.json({ profile });
  });

  app.get("/api/v1/meal-logs", async (c) => {
    const query = c.req.query();
    const tenant = buildTenantServices(c.get("user").id);
    const logs = await tenant.mealLogService.listRecent({
      days: query.days !== undefined ? Number(query.days) : undefined,
      limit: query.limit !== undefined ? Number(query.limit) : undefined,
    });
    return c.json({ logs });
  });

  app.post("/api/v1/meal-logs", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const log = await tenant.mealLogService.create(body, "user");
    return c.json({ log }, 201);
  });

  app.delete("/api/v1/meal-logs/:id", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    await tenant.mealLogService.delete(c.req.param("id"));
    return c.json({ deleted: true });
  });

  app.post("/api/v1/pending-actions/:id/decision", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const output = await tenant.pendingActionService.decide(
      c.req.param("id"),
      body,
    );
    return c.json(output);
  });

  app.get("/api/v1/settings/reminders", async (c) => {
    const tenant = buildTenantServices(c.get("user").id);
    const settings = await tenant.reminderService.getSettingsView();
    return c.json({ settings });
  });

  app.put("/api/v1/settings/reminders", async (c) => {
    const body = await c.req.json();
    const tenant = buildTenantServices(c.get("user").id);
    const settings = await tenant.reminderService.updateSettings(body);
    return c.json({ settings });
  });

  app.post("/api/v1/settings/reminders/test", async (c) => {
    const user = c.get("user");
    await enforceRateLimit(
      `reminder_test:${user.id}`,
      reminderTestRateLimitCfg,
    );
    const tenant = buildTenantServices(user.id);
    const result = await tenant.reminderService.sendTestReminder();
    return c.json(result);
  });
}
