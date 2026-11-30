import { Model } from "@decaf-ts/decorator-validation";
import {
  BaseModel,
  Cascade,
  manyToOne,
  oneToMany,
  oneToOne,
  pk,
  Repository,
  table,
} from "@decaf-ts/core";
import { model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { createSqliteAdapter, drizzleRepository } from "../helpers/drizzleSetup";
import type { DrizzleTestHandle } from "../helpers/drizzleSetup";

/**
 * Relation null/undefined semantics against a live SQLite database.
 *
 * - oneToOne / manyToOne: `null` removes the value (the FK column becomes
 *   NULL), `undefined` keeps it.
 * - oneToMany: `@oneToMany` is inverse-side only in Drizzle — the foreign
 *   key lives on the `@manyToOne` side and the parent stores no links.
 *   List updates on the parent are therefore a no-op: `null` (normalised to
 *   `[]` before reaching the adapter) and `undefined` must neither throw
 *   nor corrupt the row, and the children stay untouched.
 */

Model.setBuilder(Model.fromModel);

jest.setTimeout(180000);

@table("rel_null_image")
@model()
class NullRelImage extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  content!: string;

  constructor(arg?: ModelArg<NullRelImage>) {
    super(arg);
  }
}

@table("rel_null_owner")
@model()
class NullRelOwner extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<NullRelOwner>) {
    super(arg);
  }
}

@table("rel_null_child")
@model()
class NullRelChild extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @manyToOne(() => NullRelParent, {
    update: Cascade.NONE,
    delete: Cascade.NONE,
  }, false)
  parent?: NullRelParent | string;

  constructor(arg?: ModelArg<NullRelChild>) {
    super(arg);
  }
}

@table("rel_null_parent")
@model()
class NullRelParent extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  @oneToOne(() => NullRelImage, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  }, false)
  single?: NullRelImage | string;

  @manyToOne(() => NullRelOwner, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  }, false)
  many?: NullRelOwner | string;

  @oneToMany(() => NullRelChild, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  }, false)
  children?: (NullRelChild | string)[];

  constructor(arg?: ModelArg<NullRelParent>) {
    super(arg);
  }
}

let seq = 0;
const uid = (prefix: string) => `${prefix}-${++seq}`;

const parent = (
  id: string,
  extra: Partial<Record<keyof NullRelParent, any>> = {}
) => new NullRelParent({ id, name: `parent-${id}`, ...extra } as any);

describe("Drizzle (sqlite) relation null/undefined semantics", () => {
  let handle: DrizzleTestHandle;
  let repo: Repository<NullRelParent, any>;

  const imageRepo = () =>
    drizzleRepository(handle.adapter, NullRelImage) as Repository<
      NullRelImage,
      any
    >;
  const ownerRepo = () =>
    drizzleRepository(handle.adapter, NullRelOwner) as Repository<
      NullRelOwner,
      any
    >;
  const childRepo = () =>
    drizzleRepository(handle.adapter, NullRelChild) as Repository<
      NullRelChild,
      any
    >;

  beforeAll(async () => {
    handle = await createSqliteAdapter([
      NullRelImage,
      NullRelOwner,
      NullRelChild,
      NullRelParent,
    ]);
    repo = drizzleRepository(handle.adapter, NullRelParent) as Repository<
      NullRelParent,
      any
    >;
  });

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  const createWithRelations = async () => {
    const pid = uid("p");
    const imageId = uid("img");
    const ownerId = uid("own");
    const childId = uid("ch");

    await imageRepo().create(new NullRelImage({ id: imageId, content: "img" }));
    await ownerRepo().create(new NullRelOwner({ id: ownerId, name: "owner" }));

    const created = await repo.create(
      parent(pid, {
        single: imageId,
        many: ownerId,
        children: [new NullRelChild({ id: childId, name: "child" })],
      })
    );
    expect(created.single).toBe(imageId);
    expect(created.many).toBe(ownerId);
    // The returned model reflects the requested links (scalar pks).
    expect((created as any).children).toEqual([childId]);
    return { pid, imageId, ownerId, childId };
  };

  it("oneToOne: null removes the value, undefined keeps it", async () => {
    const { pid, imageId } = await createWithRelations();

    await repo.update(parent(pid, { single: null }));
    expect((await repo.read(pid)).single ?? undefined).toBeUndefined();
    // cascade (both guards CASCADE): the removed related row is deleted.
    await expect(imageRepo().read(imageId)).rejects.toBeDefined();

    const { pid: pid2, imageId: imageId2 } = await createWithRelations();
    await repo.update(parent(pid2, { single: undefined }));
    expect((await repo.read(pid2)).single).toBe(imageId2);

    expect(imageId).toBeDefined();
  });

  it("manyToOne: null removes the value, undefined keeps it", async () => {
    const { pid, ownerId } = await createWithRelations();

    await repo.update(parent(pid, { many: null }));
    expect((await repo.read(pid)).many ?? undefined).toBeUndefined();

    const { pid: pid2, ownerId: ownerId2 } = await createWithRelations();
    await repo.update(parent(pid2, { many: undefined }));
    expect((await repo.read(pid2)).many).toBe(ownerId2);

    expect(ownerId).toBeDefined();
  });

  it("oneToMany: null is a no-op and does not corrupt the row", async () => {
    const { pid, childId } = await createWithRelations();

    await repo.update(parent(pid, { children: null }));
    const read = await repo.read(pid);
    expect((read.children ?? []) as any[]).toHaveLength(0);

    // The child row still exists and is untouched.
    const child = await childRepo().read(childId);
    expect(child.name).toBe("child");
  });

  it("oneToMany: undefined is a no-op", async () => {
    const { pid, childId } = await createWithRelations();

    await repo.update(parent(pid, { children: undefined }));
    const read = await repo.read(pid);
    // There is no link column on the parent side, so nothing is kept and
    // nothing is cleared.
    expect(read.children).toBeUndefined();

    const child = await childRepo().read(childId);
    expect(child.name).toBe("child");
  });
});
