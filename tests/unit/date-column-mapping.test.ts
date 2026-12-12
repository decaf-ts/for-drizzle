/**
 * Locks the for-drizzle contract for how a decaf `@date` property becomes a
 * Drizzle column, and how the recorded date kind drives the physical column.
 *
 * Contract under test (SAA-4042 / parent SAA-4028):
 * - `@date()` alone records a timestamp kind: a format with a time token
 *   (H/h/m/s/S/a/A) or no format => timestamp (integer `timestamp_ms` on
 *   SQLite, `timestamp` on PostgreSQL, `datetime` on MySQL).
 * - `@date("yyyy-MM-dd")` (date-only tokens only) records a date-only kind:
 *   SQL `date` on PostgreSQL/MySQL and `text` storing `yyyy-MM-dd` on SQLite
 *   (SQLite has no native date type).
 * - `@date() + @column()` still yields exactly one column.
 * - An explicit `@type(...)` overrides the format-driven inference.
 * - `@transient()` emits no column; `@readonly()` still emits exactly one
 *   (update protection is enforced by decaf's ReadOnlyValidator, not the column).
 * - `createdAt`/`updatedAt` stay timestamps on every dialect.
 */
import "../../src";
import {
  BaseModel,
  column,
  pk,
  table,
} from "@decaf-ts/core";
import {
  date,
  Model,
  model,
  ModelArg,
  type,
} from "@decaf-ts/decorator-validation";
import { readonly, transient } from "@decaf-ts/db-decorators";
import { uses } from "@decaf-ts/decoration";
import {
  DrizzleFlavour,
  formatDateOnly,
  parseDateOnly,
  translateModel,
} from "../../src";
import type { DrizzleDialect } from "../../src";

Model.setBuilder(Model.fromModel);

@uses(DrizzleFlavour)
@table("date_map_default")
@model()
class DateDefaultModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date()
  d!: Date;

  constructor(arg?: ModelArg<DateDefaultModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_map_dateonly")
@model()
class DateOnlyFormatModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date("yyyy-MM-dd")
  d!: Date;

  constructor(arg?: ModelArg<DateOnlyFormatModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_map_datetime")
@model()
class DateTimeFormatModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date("dd/MM/yyyy HH:mm")
  d!: Date;

  constructor(arg?: ModelArg<DateTimeFormatModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_map_column")
@model()
class DateColumnModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date()
  @column()
  d!: Date;

  constructor(arg?: ModelArg<DateColumnModel>) {
    super(arg);
  }
}

/* An explicit @type(Date) wins over the date-only format inference. */
@uses(DrizzleFlavour)
@table("date_map_explicit_date")
@model()
class DateExplicitTypeModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date("yyyy-MM-dd")
  @type(Date)
  d!: Date;

  constructor(arg?: ModelArg<DateExplicitTypeModel>) {
    super(arg);
  }
}

/* An explicit @type(String) wins and turns the property into a text column. */
@uses(DrizzleFlavour)
@table("date_map_explicit_string")
@model()
class DateExplicitStringModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date("yyyy-MM-dd")
  @type(String)
  d!: Date;

  constructor(arg?: ModelArg<DateExplicitStringModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_map_transient")
@model()
class DateTransientModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date()
  @transient()
  d!: Date;

  constructor(arg?: ModelArg<DateTransientModel>) {
    super(arg);
  }
}

@uses(DrizzleFlavour)
@table("date_map_readonly")
@model()
class DateReadonlyModel extends BaseModel {
  @pk({ type: Number, generated: false })
  id!: number;

  @date()
  @readonly()
  d!: Date;

  constructor(arg?: ModelArg<DateReadonlyModel>) {
    super(arg);
  }
}

function resolved(
  model: any,
  dialect: DrizzleDialect,
  prop: string
): { def: any; sqlType: string; dataType: string; mode?: string } {
  const schema = translateModel(model, dialect);
  const column: any = (schema.table as any)[prop];
  return {
    def: schema.columns[prop],
    sqlType: column?.getSQLType(),
    dataType: column?.dataType,
    mode: column?.mode,
  };
}

describe("decaf @date → Drizzle column kind (per dialect)", () => {
  it.each([
    ["sqlite", "date", "integer", "date", "timestamp_ms"],
    ["postgres", "date", "timestamp", "date", undefined],
    ["mysql", "date", "datetime", "date", undefined],
  ] as [DrizzleDialect, string, string, string, string | undefined][])(
    "@date() with no format is a timestamp column on %s",
    (dialect, kind, sqlType, dataType, mode) => {
      const c = resolved(DateDefaultModel, dialect, "d");
      expect(c.def.type).toBe(kind);
      expect(c.sqlType).toBe(sqlType);
      expect(c.dataType).toBe(dataType);
      expect(c.mode).toBe(mode);
    }
  );

  it.each([
    ["sqlite", "date", "integer", "date", "timestamp_ms"],
    ["postgres", "date", "timestamp", "date", undefined],
    ["mysql", "date", "datetime", "date", undefined],
  ] as [DrizzleDialect, string, string, string, string | undefined][])(
    "@date(format with time token) is a timestamp column on %s",
    (dialect, kind, sqlType, dataType, mode) => {
      const c = resolved(DateTimeFormatModel, dialect, "d");
      expect(c.def.type).toBe(kind);
      expect(c.sqlType).toBe(sqlType);
      expect(c.dataType).toBe(dataType);
      expect(c.mode).toBe(mode);
    }
  );

  it.each([
    ["sqlite", "text", "string"],
    ["postgres", "date", "string"],
    ["mysql", "date", "string"],
  ] as [DrizzleDialect, string, string][])(
    '@date("yyyy-MM-dd") is a date-only column on %s',
    (dialect, sqlType, dataType) => {
      const c = resolved(DateOnlyFormatModel, dialect, "d");
      expect(c.def.type).toBe("dateonly");
      expect(c.sqlType).toBe(sqlType);
      expect(c.dataType).toBe(dataType);
    }
  );

  it.each(["sqlite", "postgres", "mysql"] as DrizzleDialect[])(
    "createdAt/updatedAt stay timestamp columns on %s",
    (dialect) => {
      const createdAt = resolved(DateDefaultModel, dialect, "createdAt");
      const updatedAt = resolved(DateDefaultModel, dialect, "updatedAt");
      expect(createdAt.def.type).toBe("date");
      expect(updatedAt.def.type).toBe("date");
    }
  );
});

describe("decaf @date → Drizzle column composition", () => {
  it("@date + @column yields exactly one column", () => {
    const schema = translateModel(DateColumnModel, "sqlite");
    const columns = Object.keys(schema.columns).filter((key) => key === "d");
    expect(columns).toHaveLength(1);
    expect(schema.columns.d.type).toBe("date");
  });

  it("an explicit @type(Date) overrides a date-only format to timestamp", () => {
    const schema = translateModel(DateExplicitTypeModel, "sqlite");
    expect(schema.columns.d.type).toBe("date");
    expect((schema.table as any).d.getSQLType()).toBe("integer");
  });

  it("an explicit @type(String) overrides a date-only @date to a text column", () => {
    const schema = translateModel(DateExplicitStringModel, "sqlite");
    expect(schema.columns.d.type).toBe("string");
    expect((schema.table as any).d.getSQLType()).toBe("text");
  });

  it("@transient emits no column for a @date property", () => {
    const schema = translateModel(DateTransientModel, "sqlite");
    expect(schema.columns.d).toBeUndefined();
    expect((schema.table as any).d).toBeUndefined();
  });

  it("@readonly still emits exactly one timestamp column", () => {
    const schema = translateModel(DateReadonlyModel, "sqlite");
    expect(schema.columns.d.type).toBe("date");
    expect((schema.table as any).d.getSQLType()).toBe("integer");
  });
});

describe("date-only value helpers preserve the local calendar date", () => {
  it("formatDateOnly uses local components", () => {
    expect(formatDateOnly(new Date(2024, 0, 2, 23, 59, 59, 999))).toBe(
      "2024-01-02"
    );
  });

  it("parseDateOnly builds a local-midnight Date", () => {
    const parsed = parseDateOnly("2024-01-02");
    expect(parsed.getFullYear()).toBe(2024);
    expect(parsed.getMonth()).toBe(0);
    expect(parsed.getDate()).toBe(2);
    expect(parsed.getHours()).toBe(0);
    expect(parsed.getMinutes()).toBe(0);
    expect(parsed.getSeconds()).toBe(0);
  });

  it("round-trips a local calendar date", () => {
    expect(formatDateOnly(parseDateOnly("2024-12-31"))).toBe("2024-12-31");
  });
});
