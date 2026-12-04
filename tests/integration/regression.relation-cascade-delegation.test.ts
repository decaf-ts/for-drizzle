import { Model } from "@decaf-ts/decorator-validation";
import { model, ModelArg, required } from "@decaf-ts/decorator-validation";
import {
  BaseModel,
  cacheModelForPopulate,
  Cascade,
  cascadeDelete,
  Context,
  getPopulateKey,
  manyToOne,
  manyToOneOnUpdate,
  oneToMany,
  oneToManyOnDelete,
  oneToOne,
  oneToOneOnUpdate,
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
 * Relation cascade delegation evidence for for-drizzle on a rebuilt, fixed
 * @decaf-ts/core (SAA-2417 / SAA-2419 / SAA-2426).
 *
 * for-drizzle models `@oneToMany` as the inverse side of `@manyToOne`: the FK
 * lives on the child table and the parent stores no child links. A repository
 * parent update therefore cannot see the previously-related children, so decaf
 * has no old/new pair to diff. Behaviour 1 is exercised through the core
 * `cascadeDelete` handler with real drizzle repositories (the same handler a
 * parent-backed adapter invokes), and the parent-update limitation is asserted
 * explicitly. Behaviours 2-5 run on real drizzle repositories.
 *
 * Numeric primary keys are used on purpose: the adapter emits an unbounded TEXT
 * column for a related string primary key while the referenced key is
 * VARCHAR(255), which MySQL rejects (foreign key type mismatch). That is the
 * pre-existing adapter DDL defect documented by the sibling
 * `regression.populate-cache-eviction` suite.
 *
 * The suite records the real FK delete rule on each dialect so SAA-2419 can
 * distinguish DB delegation from decaf `cascadeDelete` -> `deleteAll`.
 */

Model.setBuilder(Model.fromModel);
jest.setTimeout(300000);

function nextId(): number {
  return ++seq;
}
let seq = 0;

@table("rc_dz_parent")
@model()
class DzParent extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @oneToMany(
    () => DzChild,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    true
  )
  children?: DzChild[];

  constructor(arg?: ModelArg<DzParent>) {
    super(arg);
  }
}

@table("rc_dz_child")
@model()
class DzChild extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @manyToOne(
    () => DzParent,
    { update: Cascade.NONE, delete: Cascade.NONE },
    false
  )
  parent?: DzParent | number;

  constructor(arg?: ModelArg<DzChild>) {
    super(arg);
  }
}

/**
 * Parent-delete delegation model. The child FK is NOT NULL (the relation is
 * @required) and declares Cascade.CASCADE on delete, so for-drizzle emits a
 * real DB `ON DELETE CASCADE`. A raw parent-row delete therefore removes the
 * child at the database level (distinct from the update-removal model above).
 */
@table("rc_dz_del_parent")
@model()
class DzDelParent extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @oneToMany(
    () => DzDelChild,
    { update: Cascade.NONE, delete: Cascade.CASCADE },
    false
  )
  children?: DzDelChild[];

  constructor(arg?: ModelArg<DzDelParent>) {
    super(arg);
  }
}

@table("rc_dz_del_child")
@model()
class DzDelChild extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @required()
  @manyToOne(
    () => DzDelParent,
    { update: Cascade.NONE, delete: Cascade.CASCADE },
    false
  )
  parent!: DzDelParent | number;

  constructor(arg?: ModelArg<DzDelChild>) {
    super(arg);
  }
}

@table("rc_dz_image")
@model()
class DzImage extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  content!: string;

  constructor(arg?: ModelArg<DzImage>) {
    super(arg);
  }
}

@table("rc_dz_owner")
@model()
class DzOwner extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<DzOwner>) {
    super(arg);
  }
}

@table("rc_dz_single")
@model()
class DzSingleParent extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  @oneToOne(
    () => DzImage,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  single?: DzImage | number;

  @manyToOne(
    () => DzOwner,
    { update: Cascade.CASCADE, delete: Cascade.CASCADE },
    false
  )
  many?: DzOwner | number;

  constructor(arg?: ModelArg<DzSingleParent>) {
    super(arg);
  }
}

const MODELS = [
  DzParent,
  DzChild,
  DzDelParent,
  DzDelChild,
  DzImage,
  DzOwner,
  DzSingleParent,
];

const confdeltypeMap: Record<string, string> = {
  n: "SET NULL",
  c: "CASCADE",
  a: "NO ACTION",
  r: "RESTRICT",
  d: "SET DEFAULT",
};

function parent(id: number, children?: (DzChild | number)[]): DzParent {
  return new DzParent({ id, name: `parent-${id}`, children } as any);
}

function child(id: number): DzChild {
  return new DzChild({ id, name: `child-${id}` } as any);
}

function singleParent(
  id: number,
  extra: Partial<Record<keyof DzSingleParent, any>> = {}
): DzSingleParent {
  return new DzSingleParent({ id, name: `single-${id}`, ...extra } as any);
}

async function foreignKeyOnDelete(
  handle: DrizzleTestHandle,
  tableName: string
): Promise<string | undefined> {
  let rawRule: string | undefined;
  let mapped: string | undefined;
  if (handle.dialect === "mysql") {
    const rows = (await handle.adapter.raw(
      "SELECT DELETE_RULE AS rule FROM information_schema.REFERENTIAL_CONSTRAINTS " +
        `WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = '${tableName}'`,
      true
    )) as any[];
    rawRule = rows[0]?.rule;
    mapped = rawRule;
  } else if (handle.dialect === "postgres") {
    const rows = (await handle.adapter.raw(
      "SELECT c.confdeltype AS rule FROM pg_constraint c " +
        "JOIN pg_class cl ON cl.oid = c.conrelid " +
        `WHERE c.contype = 'f' AND cl.relname = '${tableName}'`,
      true
    )) as any[];
    rawRule = rows[0]?.rule;
    mapped = confdeltypeMap[rawRule as string];
  } else {
    const rows = (await handle.adapter.raw(
      `PRAGMA foreign_key_list('${tableName}')`,
      true
    )) as any[];
    rawRule = rows[0]?.on_delete;
    mapped = rawRule;
  }
   
  console.log(
    `[SAA-2426][fk] ${handle.dialect} ${tableName}: rule=${rawRule} (${mapped})`
  );
  return mapped;
}

function regressionSuite(
  label: string,
  create: () => Promise<DrizzleTestHandle | undefined>,
  timeout: number = MYSQL_TEST_TIMEOUT_MS
) {
  describe(label, () => {
    let handle: DrizzleTestHandle;
    let parents: Repository<DzParent, any>;
    let children: Repository<DzChild, any>;
    let delParents: Repository<DzDelParent, any>;
    let delChildren: Repository<DzDelChild, any>;
    let singles: Repository<DzSingleParent, any>;
    let images: Repository<DzImage, any>;
    let owners: Repository<DzOwner, any>;

    beforeAll(async () => {
      handle = (await create()) as DrizzleTestHandle;
      await handle.adapter.index(...MODELS);
      parents = drizzleRepository(handle.adapter, DzParent);
      children = drizzleRepository(handle.adapter, DzChild);
      delParents = drizzleRepository(handle.adapter, DzDelParent);
      delChildren = drizzleRepository(handle.adapter, DzDelChild);
      singles = drizzleRepository(handle.adapter, DzSingleParent);
      images = drizzleRepository(handle.adapter, DzImage);
      owners = drizzleRepository(handle.adapter, DzOwner);
    }, timeout);

    afterAll(async () => {
      if (handle) await handle.cleanup();
    });

    const updateContext = async (model: any) =>
      (await Context.from(
        OperationKeys.UPDATE,
        { cacheForPopulate: {}, applyUpdateValidation: true, mergeForUpdate: true },
        model
      )) as Context<any>;

    const seedCache = async (
      ctx: Context<any>,
      owner: any,
      key: string,
      id: number,
      value: any
    ) => {
      if (!ctx.getOrUndefined("cacheForPopulate"))
        ctx.accumulate({ cacheForPopulate: {} });
      await cacheModelForPopulate(ctx, owner, key as any, id, value);
    };

    const seedPair = async () => {
      const pid = nextId();
      const retainedId = nextId();
      const removedId = nextId();
      const created = await parents.create(
        parent(pid, [child(retainedId), child(removedId)])
      );
      return { pid, retainedId, removedId, created };
    };

    it(
      "adapter limitation: a parent-level update cannot see inverse one-to-many children, so it removes no child (documented for-drizzle behaviour)",
      async () => {
        const { pid, retainedId, removedId } = await seedPair();
        const ctx = await updateContext(DzParent);
        await seedCache(ctx, parent(pid), "children", retainedId, {
          id: retainedId,
          name: "retained",
        });
        await seedCache(ctx, parent(pid), "children", removedId, {
          id: removedId,
          name: "removed",
        });

        await parents.update(parent(pid, [retainedId]));

        // The FK is on the child table and the parent stores no child links, so
        // decaf has no old relation to diff and both rows remain.
        await expect(children.read(retainedId)).resolves.toBeDefined();
        await expect(children.read(removedId)).resolves.toBeDefined();
      },
      timeout
    );

    it(
      "1. core cascadeDelete removes one child through drizzle delete and evicts only its populate entry",
      async () => {
        const { pid, retainedId, removedId } = await seedPair();
        const ctx = await updateContext(DzParent);
        const cachedRetained = await children.read(retainedId);
        const cachedRemoved = await children.read(removedId);
        const parentRef = parent(pid);
        await seedCache(ctx, parentRef, "children", retainedId, cachedRetained);
        await seedCache(ctx, parentRef, "children", removedId, cachedRemoved);

        const retainedKey = getPopulateKey(
          DzParent.name,
          "children",
          retainedId
        );
        const removedKey = getPopulateKey(DzParent.name, "children", removedId);
        const cacheBefore = ctx.get("cacheForPopulate") as Record<string, any>;
        expect(cacheBefore[retainedKey]).toBeDefined();
        expect(cacheBefore[removedKey]).toBeDefined();

        const relationMeta = Model.relations(DzParent, "children") as any;
        const deleteSpy = jest.spyOn(handle.adapter, "delete");
        let deleteCalls: any[] = [];
        try {
          await cascadeDelete.call(
            parents,
            ctx,
            relationMeta,
            "children" as any,
            parent(pid, [retainedId]),
            parent(pid, [retainedId, removedId])
          );
          deleteCalls = deleteSpy.mock.calls.slice();
        } finally {
          deleteSpy.mockRestore();
        }

        // Removal is the decaf cascadeDelete -> repository deleteAll ->
        // adapter.delete path, not a DB row-delete cascade.
        expect(
          deleteCalls.some((call) => call[1] === removedId)
        ).toBe(true);

        await expect(children.read(removedId)).rejects.toBeDefined();
        await expect(children.read(retainedId)).resolves.toBeDefined();
        const cacheAfter = ctx.get("cacheForPopulate") as Record<string, any>;
        expect(cacheAfter[removedKey]).toBeUndefined();
        expect(cacheAfter[retainedKey]).toBeDefined();
      },
      timeout
    );

    it(
      "2. same-context populate returns only the retained child",
      async () => {
        const { pid, retainedId, removedId } = await seedPair();
        const ctx = await updateContext(DzParent);
        const cachedRetained = await children.read(retainedId);
        const cachedRemoved = await children.read(removedId);
        const parentRef = parent(pid);
        await seedCache(ctx, parentRef, "children", retainedId, cachedRetained);
        await seedCache(ctx, parentRef, "children", removedId, cachedRemoved);

        const relationMeta = Model.relations(DzParent, "children") as any;
        await cascadeDelete.call(
          parents,
          ctx,
          relationMeta,
          "children" as any,
          parent(pid, [retainedId]),
          parent(pid, [retainedId, removedId])
        );

        const probe = parent(pid, [retainedId]);
        await populate.call(parents, ctx, relationMeta, "children", probe);
        const ids = (probe.children ?? []).map((c: any) => `${c.id ?? c}`);
        expect(ids).toEqual([`${retainedId}`]);
        expect(ids).not.toContain(`${removedId}`);
        expect(
          (ctx.get("cacheForPopulate") as Record<string, any>)[
            getPopulateKey(DzParent.name, "children", removedId)
          ]
        ).toBeUndefined();
      },
      timeout
    );

    it(
      "3. retained child is cache-served without an adapter read",
      async () => {
        const { pid, retainedId, removedId } = await seedPair();
        const ctx = await updateContext(DzParent);
        const cachedRetained = await children.read(retainedId);
        const cachedRemoved = await children.read(removedId);
        const parentRef = parent(pid);
        await seedCache(ctx, parentRef, "children", retainedId, cachedRetained);
        await seedCache(ctx, parentRef, "children", removedId, cachedRemoved);

        const relationMeta = Model.relations(DzParent, "children") as any;
        await cascadeDelete.call(
          parents,
          ctx,
          relationMeta,
          "children" as any,
          parent(pid, [retainedId]),
          parent(pid, [retainedId, removedId])
        );

        const readSpy = jest.spyOn(handle.adapter, "read");
        try {
          const probe = parent(pid, [retainedId]);
          await populate.call(parents, ctx, relationMeta, "children", probe);
          expect((probe.children ?? []).length).toBe(1);
          expect((probe.children ?? [])[0]).toBe(cachedRetained);
          expect(readSpy).not.toHaveBeenCalled();
        } finally {
          readSpy.mockRestore();
        }
      },
      timeout
    );

    it(
      "4. a failed cascade delete propagates and leaves the cache intact",
      async () => {
        const { pid, retainedId, removedId } = await seedPair();
        const ctx = await updateContext(DzParent);
        const cachedRemoved = await children.read(removedId);
        const parentRef = parent(pid);
        const removedKey = getPopulateKey(DzParent.name, "children", removedId);
        await seedCache(ctx, parentRef, "children", removedId, cachedRemoved);

        const protoSpy = jest
          .spyOn(Repository.prototype as any, "deleteAll")
          .mockRejectedValueOnce(new Error("forced cascade delete failure"));
        const instSpy = jest
          .spyOn(children as any, "deleteAll")
          .mockRejectedValueOnce(new Error("forced cascade delete failure"));

        const relationMeta = Model.relations(DzParent, "children") as any;
        const updated = parent(pid, [retainedId]);
        const old = parent(pid, [retainedId, removedId]);
        let threw = false;
        try {
          await cascadeDelete.call(
            parents,
            ctx,
            relationMeta,
            "children" as any,
            updated,
            old
          );
        } catch {
          threw = true;
        }

        const attempted = protoSpy.mock.calls.length + instSpy.mock.calls.length;
        protoSpy.mockRestore();
        instSpy.mockRestore();

        expect(attempted).toBeGreaterThan(0);
        expect(threw).toBe(true);
        const cacheAfter = ctx.get("cacheForPopulate") as Record<string, any>;
        expect(cacheAfter[removedKey]).toBe(cachedRemoved);
        await expect(children.read(removedId)).resolves.toBeDefined();
      },
      timeout
    );

    it(
      "5a. oneToOne null clears the FK and cascade-deletes the unlinked row",
      async () => {
        const pid = nextId();
        const imageId = nextId();
        await images.create(
          new DzImage({ id: imageId, content: "image" } as any)
        );
        await singles.create(singleParent(pid, { single: imageId }));

        await singles.update(singleParent(pid, { single: null }));

        const read = await singles.read(pid);
        expect((read.single as any) ?? undefined).toBeUndefined();
        await expect(images.read(imageId)).rejects.toBeDefined();
      },
      timeout
    );

    it(
      "5b. oneToOne undefined preserves the relation and runs cascade update",
      async () => {
        const pid = nextId();
        const imageId = nextId();
        await images.create(
          new DzImage({ id: imageId, content: "image" } as any)
        );
        await singles.create(singleParent(pid, { single: imageId }));

        await singles.update(singleParent(pid, { single: undefined }));

        const read = await singles.read(pid);
        const readImageId =
          typeof read.single === "object" && read.single
            ? `${(read.single as any).id}`
            : `${read.single}`;
        expect(readImageId).toBe(`${imageId}`);

        // Observable cascade update on the retained relation: the core retain
        // path (SAA-2417) writes the retained related model through the real
        // drizzle repository. Build the populated old relation explicitly
        // because for-drizzle does not eager-populate single relations.
        const oldModel = singleParent(pid);
        (oldModel as any).single = await images.read(imageId);
        const retained = singleParent(pid, { single: undefined });
        const ctx = await updateContext(DzSingleParent);
        const meta = Model.relations(DzSingleParent, "single") as any;
        const updateSpy = jest.spyOn(handle.adapter, "update");
        let updateCalls: any[] = [];
        try {
          await oneToOneOnUpdate.call(
            singles,
            ctx,
            meta,
            "single" as any,
            retained,
            oldModel
          );
          updateCalls = updateSpy.mock.calls.slice();
        } finally {
          updateSpy.mockRestore();
        }
        expect(`${retained.single}`).toBe(`${imageId}`);
        expect(
          updateCalls.some((call) => (call[0] as any)?.name === "DzImage")
        ).toBe(true);
      },
      timeout
    );

    it(
      "5c. manyToOne null clears the FK but retains the unlinked row",
      async () => {
        const pid = nextId();
        const ownerId = nextId();
        await owners.create(
          new DzOwner({ id: ownerId, name: "owner" } as any)
        );
        await singles.create(singleParent(pid, { many: ownerId }));

        await singles.update(singleParent(pid, { many: null }));

        const read = await singles.read(pid);
        expect((read.many as any) ?? undefined).toBeUndefined();
        await expect(owners.read(ownerId)).resolves.toBeDefined();
      },
      timeout
    );

    it(
      "5d. manyToOne undefined preserves the relation and runs cascade update",
      async () => {
        const pid = nextId();
        const ownerId = nextId();
        await owners.create(
          new DzOwner({ id: ownerId, name: "owner" } as any)
        );
        await singles.create(singleParent(pid, { many: ownerId }));

        await singles.update(singleParent(pid, { many: undefined }));

        const read = await singles.read(pid);
        const readOwnerId =
          typeof read.many === "object" && read.many
            ? `${(read.many as any).id}`
            : `${read.many}`;
        expect(readOwnerId).toBe(`${ownerId}`);

        const oldModel = singleParent(pid);
        (oldModel as any).many = await owners.read(ownerId);
        const retained = singleParent(pid, { many: undefined });
        const ctx = await updateContext(DzSingleParent);
        const meta = Model.relations(DzSingleParent, "many") as any;
        const updateSpy = jest.spyOn(handle.adapter, "update");
        let updateCalls: any[] = [];
        try {
          await manyToOneOnUpdate.call(
            singles,
            ctx,
            meta,
            "many" as any,
            retained,
            oldModel
          );
          updateCalls = updateSpy.mock.calls.slice();
        } finally {
          updateSpy.mockRestore();
        }
        expect(`${retained.many}`).toBe(`${ownerId}`);
        expect(
          updateCalls.some((call) => (call[0] as any)?.name === "DzOwner")
        ).toBe(true);
      },
      timeout
    );

    it(
      "delegation: update-removal FK is SET NULL; the parent-delete model emits a real DB ON DELETE CASCADE and a raw parent delete removes the child",
      async () => {
        const updateRemovalRule = await foreignKeyOnDelete(
          handle,
          "rc_dz_child"
        );
        expect(updateRemovalRule).toBe("SET NULL");

        const parentDeleteRule = await foreignKeyOnDelete(
          handle,
          "rc_dz_del_child"
        );
        // The child FK is NOT NULL and cascades on delete, so the physical
        // rule is ON DELETE CASCADE.
        expect(parentDeleteRule).toBe("CASCADE");

        const pid = nextId();
        const c1 = nextId();
        const c2 = nextId();
        await delParents.create(new DzDelParent({ id: pid, name: "p" } as any));
        await delChildren.create(
          new DzDelChild({ id: c1, name: "c1", parent: pid } as any)
        );
        await delChildren.create(
          new DzDelChild({ id: c2, name: "c2", parent: pid } as any)
        );

        // Raw parent-row delete: the children disappear because the DB applies
        // ON DELETE CASCADE. No decaf cascadeDelete runs here.
        await handle.adapter.raw(
          handle.dialect === "sqlite"
            ? `DELETE FROM rc_dz_del_parent WHERE id = ${pid}`
            : handle.dialect === "mysql"
              ? `DELETE FROM rc_dz_del_parent WHERE id = ${pid}`
              : `DELETE FROM rc_dz_del_parent WHERE id = ${pid}`,
          true
        );

        await expect(delChildren.read(c1)).rejects.toBeDefined();
        await expect(delChildren.read(c2)).rejects.toBeDefined();
      },
      timeout
    );

    it(
      "delegation: decaf oneToManyOnDelete removes related rows through repository deleteAll",
      async () => {
        const pid = nextId();
        const c1 = nextId();
        const c2 = nextId();
        await parents.create(parent(pid, [child(c1), child(c2)]));

        const ctx = await Context.from(OperationKeys.DELETE, {}, DzParent);
        const meta = Model.relations(DzParent, "children") as any;
        const deleteSpy = jest.spyOn(handle.adapter, "delete");
        let deleteCalls: any[] = [];
        try {
          await oneToManyOnDelete.call(
            parents,
            ctx as any,
            meta,
            "children" as any,
            parent(pid, [c1, c2])
          );
          deleteCalls = deleteSpy.mock.calls.slice();
        } finally {
          deleteSpy.mockRestore();
        }

        expect(deleteCalls.some((call) => call[1] === c1)).toBe(true);
        expect(deleteCalls.some((call) => call[1] === c2)).toBe(true);
        await expect(children.read(c1)).rejects.toBeDefined();
        await expect(children.read(c2)).rejects.toBeDefined();
      },
      timeout
    );
  });
}

// The eviction/retain behaviour under test ships in the fixed @decaf-ts/core
// build. Skip cleanly on the registry 0.40.0 install so a published-core CI run
// does not report a false failure.
import { evictModelForPopulate } from "@decaf-ts/core";
const hasFixedCore = typeof evictModelForPopulate === "function";

if (hasFixedCore) {
  regressionSuite("relation cascade delegation (sqlite)", () =>
    createSqliteAdapter()
  );
  if (hasMysql()) {
    regressionSuite("relation cascade delegation (mysql)", () =>
      createMysqlAdapter()
    );
  }
  if (hasPostgres()) {
    regressionSuite(
      "relation cascade delegation (postgres)",
      () => createPostgresAdapter(),
      POSTGRES_TEST_TIMEOUT_MS
    );
  }
} else {
  describe.skip("relation cascade delegation (requires fixed @decaf-ts/core)", () => {
    it("skips because evictModelForPopulate is not exported by the installed core", () => {
      console.warn(
        "[drizzle-tests] @decaf-ts/core does not export evictModelForPopulate; relation-cascade delegation regression skipped"
      );
    });
  });
}
