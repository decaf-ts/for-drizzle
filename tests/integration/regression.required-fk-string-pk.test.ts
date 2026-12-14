import { Model } from "@decaf-ts/decorator-validation";
import { BaseModel, Cascade, oneToOne, pk, table } from "@decaf-ts/core";
import { model, ModelArg, required } from "@decaf-ts/decorator-validation";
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
import type { Repository } from "@decaf-ts/core";

Model.setBuilder(Model.fromModel);
jest.setTimeout(180000);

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

interface ForeignKeyMetadata {
  fkType: string;
  keyType: string;
  fkNullable: string;
  onDelete: string;
}

function normalizedType(type: string, length?: number | null): string {
  if (length === null || typeof length === "undefined") return type;
  return `${type}(${length})`;
}

async function foreignKeyMetadata(
  handle: DrizzleTestHandle
): Promise<ForeignKeyMetadata> {
  if (handle.dialect === "mysql") {
    const [fkColumn] = (await handle.adapter.raw(
      "SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable " +
        "FROM information_schema.columns " +
        "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reg_str_address' " +
        "AND COLUMN_NAME = 'country'",
      true
    )) as any[];
    const [keyColumn] = (await handle.adapter.raw(
      "SELECT COLUMN_TYPE AS type FROM information_schema.columns " +
        "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reg_str_country' " +
        "AND COLUMN_NAME = 'id'",
      true
    )) as any[];
    const [constraint] = (await handle.adapter.raw(
      "SELECT DELETE_RULE AS rule FROM information_schema.REFERENTIAL_CONSTRAINTS " +
        "WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'reg_str_address' " +
        "AND CONSTRAINT_NAME = 'reg_str_address_country_fk'",
      true
    )) as any[];
    return {
      fkType: String(fkColumn.type),
      keyType: String(keyColumn.type),
      fkNullable: String(fkColumn.nullable),
      onDelete: String(constraint.rule),
    };
  }

  if (handle.dialect === "postgres") {
    const [fkColumn] = (await handle.adapter.raw(
      "SELECT data_type AS type, character_maximum_length AS length, " +
        "is_nullable AS nullable FROM information_schema.columns " +
        "WHERE table_schema = current_schema() AND table_name = 'reg_str_address' " +
        "AND column_name = 'country'",
      true
    )) as any[];
    const [keyColumn] = (await handle.adapter.raw(
      "SELECT data_type AS type, character_maximum_length AS length " +
        "FROM information_schema.columns " +
        "WHERE table_schema = current_schema() AND table_name = 'reg_str_country' " +
        "AND column_name = 'id'",
      true
    )) as any[];
    const [constraint] = (await handle.adapter.raw(
      "SELECT delete_rule AS rule FROM information_schema.referential_constraints " +
        "WHERE constraint_schema = current_schema() " +
        "AND constraint_name = 'reg_str_address_country_fk'",
      true
    )) as any[];
    return {
      fkType: normalizedType(String(fkColumn.type), fkColumn.length),
      keyType: normalizedType(String(keyColumn.type), keyColumn.length),
      fkNullable: String(fkColumn.nullable),
      onDelete: String(constraint.rule),
    };
  }

  const fkColumns = (await handle.adapter.raw(
    "PRAGMA table_info('reg_str_address')",
    true
  )) as any[];
  const keyColumns = (await handle.adapter.raw(
    "PRAGMA table_info('reg_str_country')",
    true
  )) as any[];
  const foreignKeys = (await handle.adapter.raw(
    "PRAGMA foreign_key_list('reg_str_address')",
    true
  )) as any[];
  const fkColumn = fkColumns.find((column) => column.name === "country");
  const keyColumn = keyColumns.find((column) => column.name === "id");
  const foreignKey = foreignKeys.find((fk) => fk.from === "country");
  return {
    fkType: String(fkColumn?.type),
    keyType: String(keyColumn?.type),
    fkNullable: Number(fkColumn?.notnull) === 0 ? "YES" : "NO",
    onDelete: String(foreignKey?.on_delete),
  };
}

function regressionSuite(
  label: string,
  create: () => Promise<DrizzleTestHandle | undefined>,
  timeout: number = MYSQL_TEST_TIMEOUT_MS
) {
  describe(label, () => {
    let handle: DrizzleTestHandle;
    let addresses: Repository<RegStringAddress, any>;
    let countries: Repository<RegStringCountry, any>;

    beforeAll(async () => {
      handle = (await create()) as DrizzleTestHandle;
      await handle.adapter.index(RegStringCountry, RegStringAddress);
      addresses = drizzleRepository(
        handle.adapter,
        RegStringAddress
      ) as Repository<RegStringAddress, any>;
      countries = drizzleRepository(
        handle.adapter,
        RegStringCountry
      ) as Repository<RegStringCountry, any>;
    }, timeout);

    afterAll(async () => {
      if (handle) await handle.cleanup();
    });

    it(
      "creates a NOT NULL FK whose type matches the referenced string key and cascades on delete",
      async () => {
        const metadata = await foreignKeyMetadata(handle);

        expect(metadata.fkNullable).toBe("NO");
        expect(metadata.onDelete.toUpperCase()).toBe("CASCADE");
        expect(metadata.fkType.toLowerCase()).toBe(metadata.keyType.toLowerCase());

        if (handle.dialect === "mysql") {
          expect(metadata.fkType.toLowerCase()).toBe("varchar(255)");
          expect(metadata.keyType.toLowerCase()).toBe("varchar(255)");
          expect(metadata.fkType).not.toMatch(/text/i);
        }
        if (handle.dialect === "postgres") {
          expect(metadata.fkType.toLowerCase()).toBe("character varying(255)");
          expect(metadata.keyType.toLowerCase()).toBe("character varying(255)");
          expect(metadata.fkType).not.toMatch(/text/i);
        }
      },
      timeout
    );

    it(
      "creates and reads a string-PK record with a required cascade relation",
      async () => {
        const addressId = `addr-${handle.dialect}`;
        const countryId = `country-${handle.dialect}`;

        const created = await addresses.create(
          new RegStringAddress({
            id: addressId,
            street: "Main",
            country: { id: countryId, name: "Portugal" },
          } as any)
        );
        expect(created.country).toBeDefined();
        expect((created.country as RegStringCountry).id).toBe(countryId);

        const read = await addresses.read(addressId);
        expect(read.street).toBe("Main");
        expect(read.country).toBeDefined();
        expect((read.country as RegStringCountry).id).toBe(countryId);

        const readCountry = await countries.read(countryId);
        expect(readCountry.name).toBe("Portugal");
      },
      timeout
    );
  });
}

regressionSuite("required-FK/string-PK regression (sqlite)", () =>
  createSqliteAdapter()
);
if (hasMysql()) {
  regressionSuite("required-FK/string-PK regression (mysql)", () =>
    createMysqlAdapter()
  );
} else {
  console.warn(
    "[drizzle-tests] MYSQL_URI not set: mysql string-PK required-FK regression not exercised"
  );
}

if (hasPostgres()) {
  regressionSuite(
    "required-FK/string-PK regression (postgres)",
    () => createPostgresAdapter(),
    POSTGRES_TEST_TIMEOUT_MS
  );
} else {
  console.warn(
    "[drizzle-tests] POSTGRES_URI not set: postgres string-PK required-FK regression not exercised"
  );
}
