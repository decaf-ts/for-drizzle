import { Model } from "@decaf-ts/decorator-validation";
import { model, ModelArg, required } from "@decaf-ts/decorator-validation";
import {
  BaseModel,
  Cascade,
  cacheModelForPopulate,
  cascadeDelete,
  evictModelForPopulate,
  getAndConstructJunctionTable,
  getPopulateKey,
  manyToMany,
  manyToOne,
  oneToMany,
  pk,
  populate,
  Repository,
  table,
} from "@decaf-ts/core";
import { OperationKeys } from "@decaf-ts/db-decorators";
import {
  createMysqlAdapter,
  createPostgresAdapter,
  createSqliteAdapter,
  drizzleRepository,
  hasMysql,
  hasPostgres,
  MYSQL_TEST_TIMEOUT_MS,
  POSTGRES_TEST_TIMEOUT_MS,
} from "../helpers/drizzleSetup";
import type { DrizzleTestHandle } from "../helpers/drizzleSetup";

/**
 * Regression coverage for the fixed @decaf-ts/core populate-cache eviction
 * (SAA-2361) exercised through the for-drizzle adapter.
 *
 * for-drizzle models a `@oneToMany` as the inverse side of a `@manyToOne`: the
 * foreign key lives on the child table and the parent stores no child links.
 * A repository-level parent update therefore cannot see the previously-related
 * children, so decaf's `cascadeDelete` has no old/new pair to diff. These tests
 * document that limitation and separately exercise the core cascade handler
 * with real drizzle repositories to prove that, when a cascade removal does
 * happen, the removed child is evicted from `cacheForPopulate` and the retained
 * child is still served from it.
 *
 * Numeric primary keys are used on purpose: the adapter emits an unbounded TEXT
 * column for a related string primary key while the referenced key is
 * VARCHAR(255), which MySQL rejects (foreign key type mismatch). That is an
 * unrelated pre-existing adapter DDL defect, so this suite stays on the
 * compatible numeric-key shape used by relations.both-dialects.test.ts.
 */

Model.setBuilder(Model.fromModel);
jest.setTimeout(180000);

@table("pc_parent")
@model()
class PcParent extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @oneToMany(
    () => PcChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    true
  )
  children?: PcChild[];

  constructor(arg?: ModelArg<PcParent>) {
    super(arg);
  }
}

@table("pc_tag")
@model()
class MtTag extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<MtTag>) {
    super(arg);
  }
}

@table("pc_tag_parent")
@model()
class MtParent extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @manyToMany(
    () => MtTag,
    // `update: CASCADE` is required for core to run `manyToManyOnUpdate` (the
    // add/unlink sync). `delete: NONE` keeps the related tag rows alive when the
    // owner is deleted so the junction-row teardown can be asserted without the
    // cascade also removing the tags.
    { update: Cascade.CASCADE, delete: Cascade.NONE },
    true
  )
  tags?: MtTag[];

  constructor(arg?: ModelArg<MtParent>) {
    super(arg);
  }
}

@table("pc_child")
@model()
class PcChild extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @manyToOne(
    () => PcParent,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  parent?: PcParent | number;

  constructor(arg?: ModelArg<PcChild>) {
    super(arg);
  }
}

const oneToManyMeta = {
  class: PcChild,
  cascade: { update: Cascade.CASCADE, delete: Cascade.CASCADE },
  populate: true,
} as any;

function parent(id: number, children?: PcChild[]): PcParent {
  return new PcParent({ id, name: `parent-${id}`, children } as any);
}

function child(id: number): PcChild {
  return new PcChild({ id, name: `child-${id}` } as any);
}

function tag(id: number): MtTag {
  return new MtTag({ id, name: `tag-${id}` } as any);
}

function parentWithTags(id: number, tags?: MtTag[]): MtParent {
  return new MtParent({ id, name: `parent-${id}`, tags } as any);
}

async function foreignKeyOnDelete(
  handle: DrizzleTestHandle
): Promise<string | undefined> {
  if (handle.dialect === "mysql") {
    const rows = (await handle.adapter.raw(
      "SELECT DELETE_RULE AS rule FROM information_schema.REFERENTIAL_CONSTRAINTS " +
        "WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'pc_child' " +
        "AND CONSTRAINT_NAME = 'pc_child_parent_fk'",
      true
    )) as any[];
    return rows[0]?.rule;
  }
  if (handle.dialect === "postgres") {
    const rows = (await handle.adapter.raw(
      "SELECT confdeltype FROM pg_constraint WHERE conname = 'pc_child_parent_fk'",
      true
    )) as any[];
    const map: Record<string, string> = {
      n: "SET NULL",
      c: "CASCADE",
      a: "NO ACTION",
      r: "RESTRICT",
      d: "SET DEFAULT",
    };
    return map[rows[0]?.confdeltype];
  }
  const rows = (await handle.adapter.raw(
    "PRAGMA foreign_key_list('pc_child')",
    true
  )) as any[];
  return rows[0]?.on_delete;
}

function regressionSuite(
  label: string,
  create: () => Promise<DrizzleTestHandle | undefined>,
  timeout: number = MYSQL_TEST_TIMEOUT_MS
) {
  describe(label, () => {
    let handle: DrizzleTestHandle;
    let parents: Repository<PcParent, any>;
    let children: Repository<PcChild, any>;
    let mtParents: Repository<MtParent, any>;

    beforeAll(async () => {
      handle = (await create()) as DrizzleTestHandle;
      await handle.adapter.index(PcParent, PcChild, MtParent, MtTag);
      parents = drizzleRepository(handle.adapter, PcParent) as Repository<
        PcParent,
        any
      >;
      children = drizzleRepository(handle.adapter, PcChild) as Repository<
        PcChild,
        any
      >;
      mtParents = drizzleRepository(handle.adapter, MtParent) as Repository<
        MtParent,
        any
      >;
    }, timeout);

    afterAll(async () => {
      if (handle) await handle.cleanup();
    });

    it(
      "cascade create persists two children but read does not populate the inverse one-to-many or seed cacheForPopulate",
      async () => {
        const createCtx: any = await (handle.adapter as any).context(
          OperationKeys.CREATE,
          { cacheForPopulate: {} },
          PcParent
        );
        const created = await parents.create(
          parent(1, [child(101), child(102)]),
          createCtx
        );
        expect((created as any).children).toHaveLength(2);

        expect(await children.read(101)).toBeDefined();
        expect(await children.read(102)).toBeDefined();

        const read = await parents.read(1);
        expect(read.children).toBeUndefined();
        expect(
          Object.keys(createCtx.get("cacheForPopulate") || {})
        ).toHaveLength(0);
      },
      timeout
    );

    it(
      "a repository-level parent update does not remove a child (FK lives on the child side, so decaf has no old relation values to diff)",
      async () => {
        await parents.create(parent(2, [child(103), child(104)]));

        const updateCtx: any = await (handle.adapter as any).context(
          OperationKeys.UPDATE,
          { cacheForPopulate: {} },
          PcParent
        );
        const cache = updateCtx.get("cacheForPopulate");
        const cached3 = await children.read(103);
        const cached4 = await children.read(104);
        cache[getPopulateKey(PcParent.name, "children", 103)] = cached3;
        cache[getPopulateKey(PcParent.name, "children", 104)] = cached4;

        await parents.update(parent(2, [child(103)]), updateCtx);

        // Neither child is removed by a parent update in this adapter, so no
        // eviction is expected (and none happens).
        expect(await children.read(103)).toBeDefined();
        expect(await children.read(104)).toBeDefined();
        expect(updateCtx.get("cacheForPopulate")).toHaveProperty([
          getPopulateKey(PcParent.name, "children", 103),
        ]);
        expect(updateCtx.get("cacheForPopulate")).toHaveProperty([
          getPopulateKey(PcParent.name, "children", 104),
        ]);
      },
      timeout
    );

    it(
      "core cascadeDelete removes one child through drizzle and evicts only that child's populate cache, keeping the retained child a cache hit",
      async () => {
        await parents.create(parent(3, [child(105), child(106)]));

        const ctx: any = await (handle.adapter as any).context(
          OperationKeys.UPDATE,
          { cacheForPopulate: {}, applyUpdateValidation: true, mergeForUpdate: true },
          PcParent
        );
        const cached5 = await children.read(105);
        const cached6 = await children.read(106);
        const parentRef = parent(3);
        await cacheModelForPopulate(ctx, parentRef, "children", 105, cached5);
        await cacheModelForPopulate(ctx, parentRef, "children", 106, cached6);

        const updated = parent(3, [child(105)]);
        const old = parent(3, [child(105), child(106)]);
        await cascadeDelete.call(
          parents,
          ctx,
          oneToManyMeta,
          "children" as any,
          updated,
          old
        );

        // The removed child is gone from the database...
        expect(await children.read(105)).toBeDefined();
        await expect(children.read(106)).rejects.toBeDefined();

        // ...and only its populate cache entry was evicted.
        const afterCache = ctx.get("cacheForPopulate");
        expect(afterCache).toHaveProperty([
          getPopulateKey(PcParent.name, "children", 105),
        ]);
        expect(afterCache).not.toHaveProperty([
          getPopulateKey(PcParent.name, "children", 106),
        ]);

        // The retained child is served from cache (identity), the removed one
        // falls back to the repository and fails.
        const retained = parent(3);
        (retained as any).children = [105];
        await populate.call(
          parents,
          ctx,
          oneToManyMeta,
          "children" as any,
          retained
        );
        expect((retained as any).children[0]).toBe(cached5);

        const removed = parent(3);
        (removed as any).children = [106];
        await expect(
          populate.call(
            parents,
            ctx,
            oneToManyMeta,
            "children" as any,
            removed
          )
        ).rejects.toBeDefined();
      },
      timeout
    );

    it(
      "a failed cascade delete leaves the populate cache intact",
      async () => {
        await parents.create(parent(4, [child(107)]));

        const ctx: any = await (handle.adapter as any).context(
          OperationKeys.UPDATE,
          { cacheForPopulate: {}, applyUpdateValidation: true, mergeForUpdate: true },
          PcParent
        );
        const cached7 = await children.read(107);
        const parentRef = parent(4);
        const key = getPopulateKey(PcParent.name, "children", 107);
        await cacheModelForPopulate(ctx, parentRef, "children", 107, cached7);

        const protoSpy = jest
          .spyOn(Repository.prototype as any, "deleteAll")
          .mockRejectedValueOnce(new Error("forced delete failure"));
        const instSpy = jest
          .spyOn(children as any, "deleteAll")
          .mockRejectedValueOnce(new Error("forced delete failure"));

        const updated = parent(4, []);
        const old = parent(4, [child(107)]);
        let threw = false;
        try {
          await cascadeDelete.call(
            parents,
            ctx,
            oneToManyMeta,
            "children" as any,
            updated,
            old
          );
        } catch {
          threw = true;
        }

        expect(
          instSpy.mock.calls.length + protoSpy.mock.calls.length
        ).toBeGreaterThan(0);
        expect(threw).toBe(true);
        const afterCache = ctx.get("cacheForPopulate");
        expect(afterCache).toHaveProperty([key]);
        expect(afterCache[key]).toBe(cached7);
        instSpy.mockRestore();
        protoSpy.mockRestore();
      },
      timeout
    );

    it(
      "manyToMany: create/update/delete persist real rows in the core-derived junction table",
      async () => {
        // Core links many-to-many relations through `getOrCreateJunctionModel`,
        // whose physical table/columns come from `getAndConstructJunctionTable`.
        // The adapter must create and mutate that exact table, so we read the
        // junction rows back through a repository for the core-derived model.
        const { JunctionModel, fkA, fkB } = getAndConstructJunctionTable(
          new MtParent(),
          new MtTag()
        );
        const junctionPk = Model.pk(
          JunctionModel as unknown as Model
        ) as string;
        const junctionRepo: any = Repository.forModel(
          JunctionModel as any,
          handle.adapter.alias
        );
        const rowsFor = async (parentId: number): Promise<any[]> =>
          (await junctionRepo
            .select()
            .where(junctionRepo.attr(fkA).eq(parentId))
            .execute()) as any[];

        const tagRepo = drizzleRepository(handle.adapter, MtTag);
        for (const id of [201, 202, 203, 204])
          await tagRepo.create(tag(id));

        // CREATE: link two tags and assert the physical junction rows exist.
        await mtParents.create(parentWithTags(11, [tag(201), tag(202)]));

        let rows = await rowsFor(11);
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => Number(row[fkA]) === 11)).toBe(true);
        expect(rows.every((row) => row[junctionPk] != null)).toBe(true);
        expect(new Set(rows.map((row) => Number(row[fkB])))).toEqual(
          new Set([201, 202])
        );

        // READ: the owner's many-to-many id list round-trips directly through
        // the repository (AC3). The relation is declared `populate: true`, so
        // core expands the stored id list into model instances; their ids must
        // be exactly the linked ids, in order.
        let readBack = await mtParents.read(11);
        expect((readBack.tags ?? []).map((t: any) => Number(t.id))).toEqual([
          201, 202,
        ]);

        // UPDATE: relink to a different tag set. The removed rows must be gone
        // and the new links present.
        await mtParents.update(parentWithTags(11, [tag(203), tag(204)]));

        rows = await rowsFor(11);
        expect(rows).toHaveLength(2);
        expect(rows.every((row) => Number(row[fkA]) === 11)).toBe(true);
        expect(new Set(rows.map((row) => Number(row[fkB])))).toEqual(
          new Set([203, 204])
        );

        // READ: the relinked id list round-trips through the repository too.
        readBack = await mtParents.read(11);
        expect((readBack.tags ?? []).map((t: any) => Number(t.id))).toEqual([
          203, 204,
        ]);

        // DELETE: unlink the owner. Every junction row for it is removed while
        // the related tag rows survive (`delete: Cascade.NONE`).
        await mtParents.delete(11);

        rows = await rowsFor(11);
        expect(rows).toHaveLength(0);
        await expect(tagRepo.read(203)).resolves.toBeDefined();
        await expect(tagRepo.read(204)).resolves.toBeDefined();
      },
      timeout
    );

    it(
      "deleting the parent keeps the children (DB FK ON DELETE SET NULL, not ON DELETE CASCADE) and decaf does not cascade-delete them",
      async () => {
        const rule = await foreignKeyOnDelete(handle);
        expect(rule).toBe("SET NULL");

        await parents.create(parent(5, [child(108), child(109)]));
        await parents.delete(5);

        const c8 = await children.read(108);
        const c9 = await children.read(109);
        expect(c8).toBeDefined();
        expect(c9).toBeDefined();
        expect(c8.parent ?? undefined).toBeUndefined();
        expect(c9.parent ?? undefined).toBeUndefined();
      },
      timeout
    );
  });
}

// The eviction behaviour under test ships in the fixed @decaf-ts/core build
// (`evictModelForPopulate`). Skip cleanly on the registry 0.40.0 install so CI
// with the published core does not report a false failure; the fixed-core run
// executes the full suite.
const hasFixedCore = typeof evictModelForPopulate === "function";

if (hasFixedCore) {
  regressionSuite("populate-cache eviction regression (sqlite)", () =>
    createSqliteAdapter()
  );
  if (hasMysql()) {
    regressionSuite("populate-cache eviction regression (mysql)", () =>
      createMysqlAdapter()
    );
  }
  if (hasPostgres()) {
    regressionSuite(
      "populate-cache eviction regression (postgres)",
      () => createPostgresAdapter(),
      POSTGRES_TEST_TIMEOUT_MS
    );
  }
} else {
  describe.skip("populate-cache eviction regression (requires fixed @decaf-ts/core)", () => {
    it("skips because evictModelForPopulate is not exported by the installed core", () => {
      console.warn(
        "[drizzle-tests] @decaf-ts/core does not export evictModelForPopulate; populate-cache eviction regression skipped"
      );
    });
  });
}
