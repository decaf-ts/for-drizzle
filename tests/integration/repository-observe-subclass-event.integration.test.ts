import { BaseModel, pk, Repository, table } from "@decaf-ts/core";
import type { Observer } from "@decaf-ts/core";
import { uses } from "@decaf-ts/decoration";
import { Model, model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { OperationKeys } from "@decaf-ts/db-decorators";
import { DrizzleAdapter, DrizzleFlavour } from "../../src";
import { createSqliteAdapter } from "../helpers/drizzleSetup";
import type { DrizzleTestHandle } from "../helpers/drizzleSetup";

Model.setBuilder(Model.fromModel);

jest.setTimeout(300000);

@uses(DrizzleFlavour)
@table("tst_observer_subclass_token")
@model()
class Token extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<Token>) {
    super(arg);
  }
}

@table("tst_observer_subclass_token")
@model()
class TokenModel extends Token {
  constructor(arg?: ModelArg<TokenModel>) {
    super(arg);
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("condition was not met before the timeout");
}

describe("Repository.observe subclass events", () => {
  let handle: DrizzleTestHandle;
  let baseRepo: Repository<Token, DrizzleAdapter>;
  let subclassRepo: Repository<TokenModel, DrizzleAdapter>;

  beforeAll(async () => {
    handle = await createSqliteAdapter([Token]);
    baseRepo = new Repository(handle.adapter, Token, true);
    subclassRepo = new Repository(handle.adapter, TokenModel, true);
  });

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  it("notifies a subclass repository observing the same table about base-model creates", async () => {
    const baseRefresh = jest.fn().mockResolvedValue(undefined);
    const subclassRefresh = jest.fn().mockResolvedValue(undefined);

    const baseObserver: Observer = { refresh: baseRefresh };
    const subclassObserver: Observer = { refresh: subclassRefresh };

    const baseUnobserve = baseRepo.observe(baseObserver);
    const subclassUnobserve = subclassRepo.observe(subclassObserver);

    try {
      const created = await baseRepo.create(
        new Token({ id: 1, name: "observed" })
      );
      expect(created.id).toBe(1);

      await waitFor(() => baseRefresh.mock.calls.length > 0);
      const [baseModel, baseEvent, baseId] = baseRefresh.mock.calls[0];
      expect(baseModel).toBe(Token);
      expect(String(baseEvent).toLowerCase()).toContain("create");
      expect(baseId).toBe(1);

      // A subclass decorated with the same @table is persisted to the same table,
      // so it must observe events emitted for the base model.
      await waitFor(() => subclassRefresh.mock.calls.length > 0);
      const [subclassModel, subclassEvent, subclassId] =
        subclassRefresh.mock.calls[0];
      expect(subclassModel).toBe(Token);
      expect(String(subclassEvent).toLowerCase()).toContain("create");
      expect(subclassId).toBe(1);
    } finally {
      baseUnobserve();
      subclassUnobserve();
    }
  });

  it("notifies the observer when a remote event identifies the model by name", async () => {
    const subclassRefresh = jest.fn().mockResolvedValue(undefined);
    const subclassObserver: Observer = { refresh: subclassRefresh };
    const unobserve = subclassRepo.observe(subclassObserver);

    try {
      const ctx = await handle.adapter.context(OperationKeys.CREATE, {}, Token);
      await handle.adapter.updateObservers(
        Token.name,
        OperationKeys.CREATE,
        1,
        ctx
      );
      await waitFor(() => subclassRefresh.mock.calls.length > 0);

      expect(subclassRefresh).toHaveBeenCalled();
      expect(subclassRefresh.mock.calls[0][1]).toBe(OperationKeys.CREATE);
    } finally {
      unobserve();
    }
  });

  it("matches event filters by table name and by model name", async () => {
    const ctx = await handle.adapter.context(OperationKeys.CREATE, {}, Token);
    const filter = subclassRepo.filters.onlyOnCreate;

    expect(
      filter("tst_observer_subclass_token", OperationKeys.CREATE, 1, ctx)
    ).toBe(true);
    expect(filter(Token.name, OperationKeys.CREATE, 1, ctx)).toBe(true);
    expect(filter(Token, OperationKeys.CREATE, 1, ctx)).toBe(true);
    expect(filter("unrelated", OperationKeys.CREATE, 1, ctx)).toBe(false);
    expect(filter(Token.name, OperationKeys.UPDATE, 1, ctx)).toBe(false);
  });
});
