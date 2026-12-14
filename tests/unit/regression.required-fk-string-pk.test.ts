import {
  BaseModel,
  Cascade,
  manyToOne,
  oneToOne,
  pk,
  table,
} from "@decaf-ts/core";
import { model, Model, ModelArg, required } from "@decaf-ts/decorator-validation";
import { clearSchemaCache, generateDDL } from "../../src";
import type { DrizzleDialect } from "../../src";

Model.setBuilder(Model.fromModel);

@table("reg_fk_country")
@model()
class RegFkCountry extends BaseModel {
  @pk({ type: Number })
  id!: number;

  @required()
  name!: string;

  constructor(arg?: ModelArg<RegFkCountry>) {
    super(arg);
  }
}

@table("reg_fk_required_oto")
@model()
class RegFkRequiredOneToOne extends BaseModel {
  @pk({ type: Number })
  id!: number;

  @required()
  street!: string;

  @oneToOne(RegFkCountry, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  })
  @required()
  country!: RegFkCountry;

  constructor(arg?: ModelArg<RegFkRequiredOneToOne>) {
    super(arg);
  }
}

@table("reg_fk_required_mto")
@model()
class RegFkRequiredManyToOne extends BaseModel {
  @pk({ type: Number })
  id!: number;

  @required()
  title!: string;

  @manyToOne(RegFkCountry, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  })
  @required()
  country!: RegFkCountry;

  constructor(arg?: ModelArg<RegFkRequiredManyToOne>) {
    super(arg);
  }
}

@table("reg_fk_optional_oto")
@model()
class RegFkOptionalOneToOne extends BaseModel {
  @pk({ type: Number })
  id!: number;

  @required()
  street!: string;

  @oneToOne(RegFkCountry, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  })
  country?: RegFkCountry;

  constructor(arg?: ModelArg<RegFkOptionalOneToOne>) {
    super(arg);
  }
}

@table("reg_str_country")
@model()
class RegStringCountry extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  name!: string;

  constructor(arg?: ModelArg<RegStringCountry>) {
    super(arg);
  }
}

@table("reg_str_address")
@model()
class RegStringAddress extends BaseModel {
  @pk({ type: String, generated: false })
  id!: string;

  @required()
  street!: string;

  @oneToOne(RegStringCountry, {
    update: Cascade.CASCADE,
    delete: Cascade.CASCADE,
  })
  @required()
  country!: RegStringCountry;

  constructor(arg?: ModelArg<RegStringAddress>) {
    super(arg);
  }
}

const DIALECTS: DrizzleDialect[] = ["sqlite", "mysql", "postgres"];

function quote(dialect: DrizzleDialect, name: string): string {
  return dialect === "mysql" ? `\`${name}\`` : `"${name}"`;
}

function clauses(ddl: string): string[] {
  const start = ddl.indexOf("(");
  const end = ddl.lastIndexOf(")");
  return ddl.slice(start + 1, end).split(", ");
}

function columnClause(
  ddl: string,
  dialect: DrizzleDialect,
  prop: string
): string {
  const prefix = `${quote(dialect, prop)} `;
  return clauses(ddl).find((clause) => clause.startsWith(prefix)) ?? "";
}

function columnType(
  ddl: string,
  dialect: DrizzleDialect,
  prop: string
): string {
  const clause = columnClause(ddl, dialect, prop);
  const prefix = quote(dialect, prop);
  return clause.slice(prefix.length).trim().split(/\s+/)[0];
}

function foreignKeyClause(
  ddl: string,
  dialect: DrizzleDialect,
  prop: string
): string {
  const marker = `FOREIGN KEY (${quote(dialect, prop)})`;
  return clauses(ddl).find((clause) => clause.includes(marker)) ?? "";
}

describe("regression: required relation FK delete action (SAA-2379 F1)", () => {
  beforeEach(() => clearSchemaCache());

  describe.each(DIALECTS)("%s", (dialect) => {
    it("emits a NOT NULL FK and ON DELETE CASCADE for a @required @oneToOne with cascade delete", () => {
      const [ddl] = generateDDL(RegFkRequiredOneToOne, dialect);
      expect(columnClause(ddl, dialect, "country")).toContain("NOT NULL");
      expect(foreignKeyClause(ddl, dialect, "country")).toContain(
        "ON DELETE CASCADE"
      );
    });

    it("emits a NOT NULL FK and ON DELETE CASCADE for a @required @manyToOne with cascade delete", () => {
      const [ddl] = generateDDL(RegFkRequiredManyToOne, dialect);
      expect(columnClause(ddl, dialect, "country")).toContain("NOT NULL");
      expect(foreignKeyClause(ddl, dialect, "country")).toContain(
        "ON DELETE CASCADE"
      );
    });

    it("keeps an optional cascade relation nullable and ON DELETE SET NULL", () => {
      const [ddl] = generateDDL(RegFkOptionalOneToOne, dialect);
      expect(columnClause(ddl, dialect, "country")).not.toContain("NOT NULL");
      expect(foreignKeyClause(ddl, dialect, "country")).toContain(
        "ON DELETE SET NULL"
      );
    });
  });
});

describe("regression: string primary-key FK type (SAA-2379 F2)", () => {
  beforeEach(() => clearSchemaCache());

  it.each(["mysql", "postgres"] as const)(
    "mirrors the bounded string key type on the FK column (%s)",
    (dialect) => {
      const [countryDdl] = generateDDL(RegStringCountry, dialect);
      const [addressDdl] = generateDDL(RegStringAddress, dialect);

      expect(columnType(countryDdl, dialect, "id")).toBe("VARCHAR(255)");
      expect(columnType(addressDdl, dialect, "id")).toBe("VARCHAR(255)");
      expect(columnType(addressDdl, dialect, "country")).toBe("VARCHAR(255)");
      expect(columnType(addressDdl, dialect, "country")).toBe(
        columnType(countryDdl, dialect, "id")
      );

      const fkColumn = columnClause(addressDdl, dialect, "country");
      expect(fkColumn).not.toContain("TEXT");
      expect(fkColumn).toContain("NOT NULL");
      expect(foreignKeyClause(addressDdl, dialect, "country")).toContain(
        "ON DELETE CASCADE"
      );
    }
  );
});
