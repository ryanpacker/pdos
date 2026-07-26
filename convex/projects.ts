import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./_generated/server";

// Projects are managed via the HTTP actions (bearer-token checked there), so
// these are internal-only.

const projectFields = {
  name: v.string(),
  repoPath: v.string(),
  worktreeRoot: v.string(),
  githubRepo: v.string(),
  integrationBranch: v.string(),
  prodUrl: v.optional(v.string()),
  fuelHours: v.optional(v.number()),
  templates: v.object({
    port: v.string(),
    deployment: v.string(),
  }),
};

export const upsert = internalMutation({
  args: projectFields,
  handler: async (ctx, fields) => {
    const existing = await ctx.db
      .query("projects")
      .withIndex("by_name", (q) => q.eq("name", fields.name))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, fields);
      return existing._id;
    }
    return await ctx.db.insert("projects", fields);
  },
});

// Deletes a project and every row that references it. Test and probe
// projects accumulate as Flight Rules is developed; this is how they get
// cleared out. Every table in schema.ts keyed by projectId must be listed
// here -- add new ones as the schema grows.
// Call it through `pnpm purge --id <_id> --name <name>`, which snapshots the
// deployment first -- that export is the only undo. Running this mutation
// directly via `npx convex run` skips the snapshot.
//
// expectedName is required and must match: a mistyped id then aborts rather
// than deleting the wrong project. Never route this over HTTP -- consumer
// projects hold the bearer token that would reach it.
export const purge = internalMutation({
  args: { id: v.id("projects"), expectedName: v.string() },
  handler: async (ctx, { id, expectedName }) => {
    const project = await ctx.db.get(id);
    if (!project) throw new Error(`No project with _id ${id}`);
    if (project.name !== expectedName) {
      throw new Error(
        `Refusing to purge ${id}: expected name "${expectedName}", found "${project.name}"`,
      );
    }

    const deleteAll = async (
      rows: Doc<"flights" | "towers" | "prs" | "looseEnds" | "events">[],
    ) => {
      for (const row of rows) await ctx.db.delete(row._id);
      return rows.length;
    };

    const deleted = {
      flights: await deleteAll(
        await ctx.db
          .query("flights")
          .withIndex("by_project", (q) => q.eq("projectId", id))
          .collect(),
      ),
      towers: await deleteAll(
        await ctx.db
          .query("towers")
          .withIndex("by_project", (q) => q.eq("projectId", id))
          .collect(),
      ),
      prs: await deleteAll(
        await ctx.db
          .query("prs")
          .withIndex("by_project", (q) => q.eq("projectId", id))
          .collect(),
      ),
      looseEnds: await deleteAll(
        await ctx.db
          .query("looseEnds")
          .withIndex("by_project", (q) => q.eq("projectId", id))
          .collect(),
      ),
      events: await deleteAll(
        await ctx.db
          .query("events")
          .withIndex("by_project_at", (q) => q.eq("projectId", id))
          .collect(),
      ),
    };

    await ctx.db.delete(id);
    return { purged: project.name, deleted };
  },
});

export const getByName = internalQuery({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    return await ctx.db
      .query("projects")
      .withIndex("by_name", (q) => q.eq("name", name))
      .unique();
  },
});
