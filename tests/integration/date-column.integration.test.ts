/**
 * Real database integration for decaf `@date` -> Drizzle column mapping.
 *
 * Mandatory path: a live, in-process SQLite database (`better-sqlite3`
 * `:memory:`) created by {@link createSqliteAdapter}. This suite never skips —
 * a silent skip is exactly the defect this issue removes.
 *
 * Proves end-to-end (SAA-4042 / parent SAA-4028):
 * - `@date()` (no format) and `@date(format with time tokens)` persist a
 *   timestamp column (SQLite integer `timestamp_ms`; `timestamp` on PostgreSQL,
 *   `datetime` on MySQL).
 * - `@date("yyyy-MM-dd")` (date-only tokens) persists a date-only column:
 *   SQL `date` on PostgreSQL/MySQL, `text` storing `yyyy-MM-dd` on SQLite.
 *   SQLite has no native date type — this dialect difference is intentional.
 * - the emitted column is cross-checked against the live schema via
 *   `PRAGMA table_info`, and per-dialect expectations through
 *   `translateModel`/`buildColumn`.
 * - a repository write->read returns the same instant (timestamp) or the same
 *   local calendar date (date-only); decaf date-format parsing is honoured.
 * - `createdAt`/`updatedAt` populate on insert and `updatedAt` advances on
 *   update (both stay timestamp columns because their format has time tokens).
 *
 * Date-only assertions are timezone-sensitive; run with a fixed offset, e.g.
 *
 *   TZ=America/Sao_Paulo npx jest tests/integration/date-column.integration.test.ts --runInBand
 *
 * MySQL/PostgreSQL run the same round-trip when MYSQL_URI/POSTGRES_URI are
 * configured; the suite reports which dialects actually executed.
 */
import "../../src";
import {
  BaseModel,
  pk,
  table,
} from "@decaf-ts/core";
import {
  date,
  formatDate,
  Model,
  model,
  ModelArg,
} from "@decaf-ts/decorator-validation";
import { uses } from "@decaf-ts/decoration";
import {
  buildColumn,
  DrizzleFlavour,
  SQL_DATE_FORMAT,
  SQL_TIMESTAMP_FORMAT,
  translateModel,
} from "../../src";
import type { DrizzleDialect } from "../../src";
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
import {
  sqliteTable,
} from "drizzle-orm/sqlite-core";
import { mysqlTable } from "drizzle-orm/mysql-core";
import { pgTable } from "drizzle-orm/pg-core";

Model.setBuilder(Model.fromModel);

jest.setTimeout(180000);

@uses(DrizzleFlavour)
@table("date_rt_timestamp")
@model()
class DateRoundTripModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  /* @date alone: timestamp column, no @column required. */
  @date()
  occurredAt!: Date;

  /* @date with an explicit time-token format: still a timestamp column. */
  @date("yyyy-MM-dd HH:mm:ss")
  recordedAt!: Date;

  constructor(arg?: ModelArg<DateRoundTripModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_rt_dateonly")
@model()
class DateOnlyRoundTripModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date(SQL_DATE_FORMAT)
  day!: Date;

  constructor(arg?: ModelArg<DateOnlyRoundTripModel>) {
    super(arg);
  }
}

const MODELS = [DateRoundTripModel, DateOnlyRoundTripModel];

function physical(dialect: DrizzleDialect, type: "date" | "dateonly") {
  const builder = buildColumn(dialect, "c", type, {
    primaryKey: false,
    generated: false,
    required: false,
    unique: false,
  });
  const t: any =
    dialect === "sqlite"
      ? sqliteTable("t", { c: builder })
      : dialect === "postgres"
        ? pgTable("t", { c: builder })
        : mysqlTable("t", { c: builder });
  return t.c as any;
}

/**
 * Asserts the physical column mapping for a dialect through `buildColumn` and
 * `translateModel` (no live connection needed for the PostgreSQL/MySQL
 * expectations, while SQLite is also exercised live by the suite below).
 */
function assertPerDialectMapping() {
  // buildColumn: timestamp family.
  expect(physical("sqlite", "date").getSQLType()).toBe("integer");
  expect(physical("postgres", "date").getSQLType()).toBe("timestamp");
  expect(physical("mysql", "date").getSQLType()).toBe("datetime");

  // buildColumn: date-only family (SQLite has no date type => text).
  expect(physical("sqlite", "dateonly").getSQLType()).toBe("text");
  expect(physical("postgres", "dateonly").getSQLType()).toBe("date");
  expect(physical("mysql", "dateonly").getSQLType()).toBe("date");
  expect(physical("postgres", "dateonly").dataType).toBe("string");
  expect(physical("mysql", "dateonly").dataType).toBe("string");

  // translateModel: the kind recorded by the @date decorator drives the type.
  expect(translateModel(DateRoundTripModel, "postgres").columns.occurredAt.type).toBe(
    "date"
  );
  expect(translateModel(DateRoundTripModel, "postgres").columns.createdAt.type).toBe(
    "date"
  );
  expect(translateModel(DateOnlyRoundTripModel, "postgres").columns.day.type).toBe(
    "dateonly"
  );
  expect(translateModel(DateOnlyRoundTripModel, "mysql").columns.day.type).toBe(
    "dateonly"
  );
  expect(translateModel(DateOnlyRoundTripModel, "sqlite").columns.day.type).toBe(
    "dateonly"
  );
}

async function assertRoundTrip(handle: DrizzleTestHandle): Promise<void> {
  const repo = drizzleRepository(handle.adapter, DateRoundTripModel);
  // Whole-second values: SQL_TIMESTAMP_FORMAT has no millisecond token, so the
  // decaf accessor deliberately truncates to seconds.
  const occurredAt = new Date(2024, 0, 2, 3, 4, 5, 0);
  const recordedAt = new Date(2023, 11, 31, 23, 59, 58, 0);

  const created = await repo.create(
    new DateRoundTripModel({ id: 1, occurredAt, recordedAt })
  );
  const read = await repo.read(1);

  expect(read.occurredAt).toBeInstanceOf(Date);
  expect(read.recordedAt).toBeInstanceOf(Date);
  expect(read.occurredAt.getTime()).toBe(occurredAt.getTime());
  expect(read.recordedAt.getTime()).toBe(recordedAt.getTime());
  // The decaf format is installed on the hydrated instance (end-to-end parsing).
  expect(read.occurredAt.toISOString()).toBe(
    formatDate(occurredAt, SQL_TIMESTAMP_FORMAT)
  );

  const onlyRepo = drizzleRepository(handle.adapter, DateOnlyRoundTripModel);
  const day = new Date(2024, 0, 2, 15, 30, 0, 0);
  await onlyRepo.create(new DateOnlyRoundTripModel({ id: 1, day }));
  const readDay = await onlyRepo.read(1);

  expect(readDay.day).toBeInstanceOf(Date);
  expect(formatDate(readDay.day, SQL_DATE_FORMAT)).toBe("2024-01-02");
  // date-only => local midnight; never a UTC-shifted previous/next day.
  expect(readDay.day.getFullYear()).toBe(2024);
  expect(readDay.day.getMonth()).toBe(0);
  expect(readDay.day.getDate()).toBe(2);
  expect(readDay.day.getHours()).toBe(0);
  expect(readDay.day.toISOString()).toBe("2024-01-02");

  expect(created.createdAt).toBeInstanceOf(Date);
  expect(created.updatedAt).toBeInstanceOf(Date);
  expect(read.createdAt.getTime()).toBe(created.createdAt.getTime());
}

describe("decaf @date → Drizzle (sqlite, mandatory real DB)", () => {
  let handle: DrizzleTestHandle;

  beforeAll(async () => {
    // No try/catch skip: the in-process SQLite database must always open.
    handle = await createSqliteAdapter(MODELS);
  });

  afterAll(async () => {
    if (handle) await handle.cleanup();
  });

  it("emits timestamp / date-only columns cross-checked against PRAGMA", () => {
    const tsSchema = translateModel(DateRoundTripModel, "sqlite");
    const occurred = (tsSchema.table as any).occurredAt;
    expect(tsSchema.columns.occurredAt.type).toBe("date");
    expect(occurred.getSQLType()).toBe("integer");
    expect(occurred.dataType).toBe("date");
    expect(occurred.mode).toBe("timestamp_ms");
    expect(tsSchema.columns.createdAt.type).toBe("date");
    expect(tsSchema.columns.updatedAt.type).toBe("date");

    const onlySchema = translateModel(DateOnlyRoundTripModel, "sqlite");
    const day = (onlySchema.table as any).day;
    expect(onlySchema.columns.day.type).toBe("dateonly");
    expect(day.getSQLType()).toBe("text");
    expect(day.dataType).toBe("string");

    assertPerDialectMapping();

    const client: any = (handle.adapter as any).config.client;
    const tsInfo: any[] = client
      .prepare(`PRAGMA table_info("${tsSchema.tableName}")`)
      .all();
    const tsByName = (name: string) =>
      String(tsInfo.find((c) => c.name === name)?.type).toLowerCase();
    expect(tsByName("occurredAt")).toBe("integer");
    expect(tsByName("recordedAt")).toBe("integer");
    expect(tsByName("createdAt")).toBe("integer");
    expect(tsByName("updatedAt")).toBe("integer");

    const onlyInfo: any[] = client
      .prepare(`PRAGMA table_info("${onlySchema.tableName}")`)
      .all();
    expect(
      String(onlyInfo.find((c) => c.name === "day")?.type).toLowerCase()
    ).toBe("text");
  });

  it("preserves the timestamp instant and decaf format across create/read", async () => {
    await assertRoundTrip(handle);
  });

  it("populates createdAt/updatedAt on insert and advances updatedAt on update", async () => {
    const repo = drizzleRepository(handle.adapter, DateRoundTripModel);
    const created = await repo.create(
      new DateRoundTripModel({
        id: 99,
        occurredAt: new Date(2024, 1, 1, 10, 0, 0, 0),
        recordedAt: new Date(2024, 1, 1, 10, 0, 0, 0),
      })
    );
    expect(created.createdAt).toBeInstanceOf(Date);
    expect(created.updatedAt).toBeInstanceOf(Date);

    const read = await repo.read(created.id);
    expect(read.createdAt.getTime()).toBe(created.createdAt.getTime());

    // updatedAt uses a second-resolution SQL-safe format, so wait past a whole
    // second to guarantee the persisted value advances.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    read.occurredAt = new Date(2024, 1, 2, 11, 30, 0, 0);
    const updated = await repo.update(read);

    expect(updated.updatedAt.getTime()).toBeGreaterThan(
      created.updatedAt.getTime()
    );
    // createdAt is never touched by an update.
    expect(updated.createdAt.getTime()).toBe(created.createdAt.getTime());
  });
});

describe("decaf @date → Drizzle (optional live dialects)", () => {
  if (!hasMysql()) {
    it("reports mysql coverage", () => {
      console.warn(
        "[date-column] MYSQL_URI is not set: MySQL dialect NOT exercised in this run"
      );
      expect(hasMysql()).toBe(false);
    });
  } else {
    describe("mysql", () => {
      let handle: DrizzleTestHandle | undefined;
      beforeAll(async () => {
        handle = await createMysqlAdapter(MODELS);
        if (!handle) throw new Error("mysql handle unavailable");
      }, MYSQL_TEST_TIMEOUT_MS);
      afterAll(async () => {
        if (handle) await handle.cleanup();
      });
      it(
        "round-trips timestamp and date-only values",
        async () => {
          await assertRoundTrip(handle as DrizzleTestHandle);
        },
        MYSQL_TEST_TIMEOUT_MS
      );
    });
  }

  if (!hasPostgres()) {
    it("reports postgres coverage", () => {
      console.warn(
        "[date-column] POSTGRES_URI is not set: PostgreSQL dialect NOT exercised in this run"
      );
      expect(hasPostgres()).toBe(false);
    });
  } else {
    describe("postgres", () => {
      let handle: DrizzleTestHandle | undefined;
      beforeAll(async () => {
        handle = await createPostgresAdapter(MODELS);
        if (!handle) throw new Error("postgres handle unavailable");
      }, POSTGRES_TEST_TIMEOUT_MS);
      afterAll(async () => {
        if (handle) await handle.cleanup();
      });
      it(
        "round-trips timestamp and date-only values",
        async () => {
          await assertRoundTrip(handle as DrizzleTestHandle);
        },
        POSTGRES_TEST_TIMEOUT_MS
      );
    });
  }
});
