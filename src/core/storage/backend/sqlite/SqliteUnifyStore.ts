import type { DatabaseSync, StatementSync } from "node:sqlite"
import type { EntitySchema, StoredEntityClass } from "../api/EntitySchema"
import type {
    TransactionalUnifyStoreBackend,
    TransactionalUnifyStoreDatabase,
    UnifyStore,
    UnifyStoreCollectionInfo,
    UnifyStoreCollectionTransaction,
    UnifyStoreDatabaseTransaction,
    UnifyStoreResult,
    UnifyStoreStats,
} from "../api/UnifyStore"
import {
    createValidatedCollectionTransaction,
    type UnifyStoreCollectionDriverTransaction,
    UnifyStoreCore,
    type UnifyStoreDriver,
    type UnifyStoreDriverTransaction,
} from "../core/UnifyStoreCore"
import type { NormalizedUnifyStoreQuery } from "../core/UnifyStoreQueryEvaluator"
import { type SqliteDatabaseLease, SqliteDatabaseRegistry } from "./SqliteDatabaseRegistry"
import type { SqliteMigration } from "./SqliteMigrationRegistry"
import { compileSqliteDelete, compileSqliteQuery } from "./SqliteQueryCompiler"
import {
    compileEntitySchema,
    decodeSqliteValue,
    encodeSqliteValue,
    physicalTableName,
    quoteIdentifier,
} from "./SqliteSchemaCompiler"

const APPLICATION_ID = 0x444c494e
const registry = new SqliteDatabaseRegistry()

const UNIFY_STORE_MIGRATIONS: readonly SqliteMigration[] = [
    {
        version: 1,
        name: "create_entity_schema_registry",
        migrate(database) {
            database.exec(`
				CREATE TABLE entity_schema_registry (
					schema_id TEXT PRIMARY KEY,
					schema_version INTEGER NOT NULL,
					schema_fingerprint TEXT NOT NULL,
					physical_name TEXT NOT NULL UNIQUE,
					applied_at_ms INTEGER NOT NULL
				)
			`)
        },
    },
]

interface SchemaRegistryRow {
    readonly schema_version: number
    readonly schema_fingerprint: string
    readonly physical_name: string
}

interface CountRow {
    readonly count: number
}

interface PragmaRow {
    readonly page_count?: number
    readonly page_size?: number
}

export interface SqliteReadableUnifyStoreDatabase extends TransactionalUnifyStoreDatabase {
    /**
     * Run one synchronous read-only SQLite operation under this database's lease lock.
     *
     * Used for exact SQL aggregations that cannot be expressed through row-fetching
     * `UnifyStore` queries without materializing tens of thousands of entities into JS memory.
     */
    read<TResult>(operation: (database: DatabaseSync) => TResult): Promise<TResult>
}

export class SqliteUnifyStoreBackend implements TransactionalUnifyStoreBackend {
    async open(location: string, options: { readonly?: boolean } = {}): Promise<SqliteReadableUnifyStoreDatabase> {
        const lease = await registry.acquire(location, {
            applicationId: APPLICATION_ID,
            migrations: UNIFY_STORE_MIGRATIONS,
            readonly: options.readonly,
        })
        return new SqliteUnifyStoreDatabase(lease, options.readonly ?? false)
    }
}

class SqliteUnifyStoreDatabase implements SqliteReadableUnifyStoreDatabase {
    private closed = false
    private closePromise: Promise<void> | undefined

    constructor(
        private readonly lease: SqliteDatabaseLease,
        private readonly readOnly: boolean,
    ) {}

    async hasStore<TEntity extends object>(entity: StoredEntityClass<TEntity>): Promise<boolean> {
        this.assertOpen()
        return await this.lease.withLock(() => {
            this.assertOpen()
            return hasEntitySchema(this.lease.database, entity.storage)
        })
    }

    async openStore<TEntity extends object>(entity: StoredEntityClass<TEntity>): Promise<UnifyStore<TEntity>> {
        this.assertOpen()
        await this.lease.withLock(() => {
            this.assertOpen()
            if (this.readOnly) {
                if (!hasEntitySchema(this.lease.database, entity.storage))
                    throw new Error(`Missing entity schema ${entity.storage.schemaId}`)
            } else {
                ensureEntitySchema(this.lease.database, entity.storage)
            }
        })
        return new UnifyStoreCore(entity.storage, new SqliteUnifyStoreDriver(this.lease, entity.storage, this.readOnly))
    }

    async collections(): Promise<readonly UnifyStoreCollectionInfo[]> {
        this.assertOpen()
        return await this.lease.withLock(() => {
            this.assertOpen()
            const rows = this.lease.database
                .prepare("SELECT schema_id, schema_version, schema_fingerprint FROM entity_schema_registry ORDER BY schema_id")
                .all() as unknown as Array<{ schema_id: string; schema_version: number; schema_fingerprint: string }>
            return rows.map((row) => ({
                schemaId: row.schema_id,
                version: row.schema_version,
                fingerprint: row.schema_fingerprint,
            }))
        })
    }

    /**
     * Runs one `BEGIN IMMEDIATE` transaction across every collection of this file.
     * Collections must have been opened with `openStore` beforehand, because creating a
     * table inside the transaction would need a nested transaction.
     */
    async transaction<TResult>(
        operation: (transaction: UnifyStoreDatabaseTransaction) => TResult | Promise<TResult>,
    ): Promise<TResult> {
        this.assertOpen()
        return await this.lease.withLock(async () => {
            this.assertOpen()
            const database = this.lease.database
            const stores = new Map<string, UnifyStoreCollectionTransaction<object>>()
            database.exec("BEGIN IMMEDIATE")
            try {
                const result = await operation({
                    store: <TEntity extends object>(
                        entity: StoredEntityClass<TEntity>,
                    ): UnifyStoreCollectionTransaction<TEntity> => {
                        const schema = entity.storage
                        const cached = stores.get(schema.schemaId)
                        if (cached) return cached as unknown as UnifyStoreCollectionTransaction<TEntity>
                        if (!hasEntitySchema(database, schema)) {
                            throw new Error(
                                `UnifyStore collection ${schema.schemaId} must be opened before a database transaction`,
                            )
                        }
                        const store = createValidatedCollectionTransaction(
                            schema,
                            createSqliteDriverTransaction(database, schema),
                        )
                        stores.set(schema.schemaId, store as unknown as UnifyStoreCollectionTransaction<object>)
                        return store
                    },
                })
                database.exec("COMMIT")
                return result
            } catch (error) {
                rollbackPreservingOriginal(database)
                throw error
            }
        })
    }

    async read<TResult>(operation: (database: DatabaseSync) => TResult): Promise<TResult> {
        this.assertOpen()
        return await this.lease.withLock(() => {
            this.assertOpen()
            return operation(this.lease.database)
        })
    }

    close(): Promise<void> {
        this.closePromise ??= Promise.resolve().then(() => {
            this.closed = true
            this.lease.close()
        })
        return this.closePromise
    }

    private assertOpen(): void {
        if (this.closed) throw new Error("SQLite UnifyStore database is closed")
    }
}

function createSqliteDriverTransaction<TEntity extends object>(
    database: DatabaseSync,
    schema: EntitySchema<TEntity>,
): UnifyStoreCollectionDriverTransaction<TEntity> {
    return {
        query: async (query) => selectEntities(database, schema, query),
        insert: async (records) => insertEntities(database, schema, records),
        upsert: async (records) => upsertEntities(database, schema, records),
        replaceAll: async (records) => replaceAllEntities(database, schema, records),
        deleteWhere: async (where) => {
            const compiled = compileSqliteDelete(schema, where)
            database.prepare(compiled.sql).run(...compiled.bindings)
        },
    }
}

class SqliteUnifyStoreDriver<TEntity extends object> implements UnifyStoreDriver<TEntity> {
    private closed = false
    private lastRead?: { sql: string; statement: StatementSync }
    private closePromise: Promise<void> | undefined

    constructor(
        private readonly lease: SqliteDatabaseLease,
        private readonly schema: EntitySchema<TEntity>,
        private readonly readOnly: boolean,
    ) {}

    async records(query: NormalizedUnifyStoreQuery<TEntity>): Promise<TEntity[]> {
        this.assertOpen()
        return this.lease.withLock(() => {
            this.assertOpen()
            const { sql, bindings } = compileSqliteQuery(this.schema, query)
            // Consecutive keyset pages differ in bindings only. Never retain results
            // or lend the statement to another connection or transaction.
            if (this.lastRead?.sql !== sql) {
                const statement = this.database.prepare(sql)
                statement.setReturnArrays?.(true)
                this.lastRead = { sql, statement }
            }
            return hydrateRows(this.schema, this.lastRead.statement.all(...bindings))
        })
    }

    async query(query: NormalizedUnifyStoreQuery<TEntity>): Promise<UnifyStoreResult<TEntity>> {
        this.assertOpen()
        return await this.lease.withLock(() => {
            this.assertOpen()
            return {
                records: selectEntities(this.database, this.schema, query),
                stats: createStats(this.database, countEntities(this.database, this.schema)),
            }
        })
    }

    async insert(records: readonly TEntity[]): Promise<void> {
        this.assertWritable()
        await this.lease.withLock(() => {
            this.assertOpen()
            transactionSync(this.database, () => insertEntities(this.database, this.schema, records))
        })
    }

    async upsert(records: readonly TEntity[]): Promise<void> {
        this.assertOpen()
        await this.lease.withLock(() => {
            this.assertOpen()
            transactionSync(this.database, () => upsertEntities(this.database, this.schema, records))
        })
    }

    async replaceAll(records: readonly TEntity[]): Promise<void> {
        this.assertWritable()
        await this.lease.withLock(() => {
            this.assertOpen()
            transactionSync(this.database, () => replaceAllEntities(this.database, this.schema, records))
        })
    }

    async transaction<TResult>(
        operation: (transaction: UnifyStoreDriverTransaction<TEntity>) => TResult | Promise<TResult>,
    ): Promise<TResult> {
        this.assertOpen()
        return await this.lease.withLock(async () => {
            this.assertOpen()
            this.database.exec(this.readOnly ? "BEGIN" : "BEGIN IMMEDIATE")
            try {
                // A read-only connection may still query inside a transaction; SQLite
                // itself rejects any write the operation attempts.
                const result = await operation(createSqliteDriverTransaction(this.database, this.schema))
                this.database.exec("COMMIT")
                return result
            } catch (error) {
                rollbackPreservingOriginal(this.database)
                throw error
            }
        })
    }

    async stats(): Promise<UnifyStoreStats> {
        this.assertOpen()
        return await this.lease.withLock(() => {
            this.assertOpen()
            return createStats(this.database, countEntities(this.database, this.schema))
        })
    }

    close(): Promise<void> {
        this.closePromise ??= Promise.resolve().then(() => {
            this.closed = true
            this.lastRead = undefined
        })
        return this.closePromise
    }

    private get database(): DatabaseSync {
        return this.lease.database
    }

    private assertOpen(): void {
        if (this.closed) throw new Error("SQLite UnifyStore driver is closed")
    }

    private assertWritable(): void {
        this.assertOpen()
        if (this.readOnly) throw new Error("SQLite UnifyStore is read-only")
    }
}

function hasEntitySchema<TEntity extends object>(database: DatabaseSync, schema: EntitySchema<TEntity>): boolean {
    const row = readSchemaRegistryRow(database, schema.schemaId)
    if (!row) return false
    validateSchemaRegistryRow(schema, row)
    const table = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(row.physical_name) as unknown as { name: string } | undefined
    if (!table) throw new Error(`Missing entity table for ${schema.schemaId}`)
    return true
}

function ensureEntitySchema<TEntity extends object>(database: DatabaseSync, schema: EntitySchema<TEntity>): void {
    const compiled = compileEntitySchema(schema)
    const row = readSchemaRegistryRow(database, schema.schemaId)
    if (row) {
        validateSchemaRegistryRow(schema, row)
        return
    }

    transactionSync(database, () => {
        database.exec(compiled.createTableSql)
        for (const sql of compiled.createIndexSql) database.exec(sql)
        database
            .prepare(
                "INSERT INTO entity_schema_registry(schema_id, schema_version, schema_fingerprint, physical_name, applied_at_ms) VALUES (?, ?, ?, ?, ?)",
            )
            .run(schema.schemaId, schema.version, schema.fingerprint, compiled.tableName, Date.now())
    })
}

function readSchemaRegistryRow(database: DatabaseSync, schemaId: string): SchemaRegistryRow | undefined {
    return database
        .prepare("SELECT schema_version, schema_fingerprint, physical_name FROM entity_schema_registry WHERE schema_id = ?")
        .get(schemaId) as unknown as SchemaRegistryRow | undefined
}

function validateSchemaRegistryRow<TEntity extends object>(schema: EntitySchema<TEntity>, row: SchemaRegistryRow): void {
    const compiled = compileEntitySchema(schema)
    if (row.schema_version > schema.version) throw new Error(`Future entity schema version for ${schema.schemaId}`)
    if (row.schema_version !== schema.version || row.schema_fingerprint !== schema.fingerprint) {
        throw new Error(`Entity schema conflict for ${schema.schemaId}`)
    }
    if (row.physical_name !== compiled.tableName) throw new Error(`Entity physical name conflict for ${schema.schemaId}`)
}

function insertEntities<TEntity extends object>(
    database: DatabaseSync,
    schema: EntitySchema<TEntity>,
    entities: readonly TEntity[],
): void {
    if (entities.length === 0) return
    const table = quoteIdentifier(physicalTableName(schema.schemaId))
    const columns = schema.columnEntries.map(({ name }) => quoteIdentifier(name)).join(", ")
    const placeholders = schema.columnEntries.map(() => "?").join(", ")
    const statement = database.prepare(`INSERT INTO ${table} (${columns}) VALUES (${placeholders})`)
    for (const entity of entities) {
        const values = schema.dehydrate(entity)
        try {
            statement.run(...schema.columnEntries.map(({ name, column }) => encodeSqliteValue(column.kind, values[name])))
        } catch (error) {
            if (/constraint/i.test(String(error))) throw new Error(`UnifyStore conflict for ${schema.schemaId}`, { cause: error })
            throw error
        }
    }
}

/**
 * `ON CONFLICT(primary key) DO UPDATE` rather than `INSERT OR REPLACE`: the latter deletes any
 * row that collides on another unique column, silently dropping unrelated records.
 */
function upsertEntities<TEntity extends object>(
    database: DatabaseSync,
    schema: EntitySchema<TEntity>,
    entities: readonly TEntity[],
): void {
    if (entities.length === 0) return
    const table = quoteIdentifier(physicalTableName(schema.schemaId))
    const columns = schema.columnEntries.map(({ name }) => quoteIdentifier(name))
    const primaryNames = new Set(schema.primaryFields.map((field) => field.name))
    const conflictTarget = schema.primaryFields.map((field) => quoteIdentifier(field.name)).join(", ")
    const updates = schema.columnEntries
        .filter(({ name }) => !primaryNames.has(name))
        .map(({ name }) => `${quoteIdentifier(name)} = excluded.${quoteIdentifier(name)}`)
    const onConflict = updates.length > 0 ? `DO UPDATE SET ${updates.join(", ")}` : "DO NOTHING"
    const statement = database.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT (${conflictTarget}) ${onConflict}`,
    )
    for (const entity of entities) {
        const values = schema.dehydrate(entity)
        try {
            statement.run(...schema.columnEntries.map(({ name, column }) => encodeSqliteValue(column.kind, values[name])))
        } catch (error) {
            if (/constraint/i.test(String(error))) throw new Error(`UnifyStore conflict for ${schema.schemaId}`, { cause: error })
            throw error
        }
    }
}

function replaceAllEntities<TEntity extends object>(
    database: DatabaseSync,
    schema: EntitySchema<TEntity>,
    entities: readonly TEntity[],
): void {
    database.exec(`DELETE FROM ${quoteIdentifier(physicalTableName(schema.schemaId))}`)
    insertEntities(database, schema, entities)
}

function selectEntities<TEntity extends object>(
    database: DatabaseSync,
    schema: EntitySchema<TEntity>,
    query: NormalizedUnifyStoreQuery<TEntity>,
): TEntity[] {
    const compiled = compileSqliteQuery(schema, query)
    return hydrateRows(schema, database.prepare(compiled.sql).all(...compiled.bindings))
}

function hydrateRows<TEntity extends object>(schema: EntitySchema<TEntity>, rows: Record<string, unknown>[]): TEntity[] {
    // The compiler selects schema.columnEntries in declaration order. Older
    // hosts and regular queries supply named columns instead of arrays.
    return rows.map((row) => schema.decodeRow(row, decodeSqliteValue))
}

function countEntities<TEntity extends object>(database: DatabaseSync, schema: EntitySchema<TEntity>): number {
    return (
        database
            .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(physicalTableName(schema.schemaId))}`)
            .get() as unknown as CountRow
    ).count
}

function createStats(database: DatabaseSync, count: number): UnifyStoreStats {
    const pageCount = database.prepare("PRAGMA page_count").get() as unknown as PragmaRow
    const pageSize = database.prepare("PRAGMA page_size").get() as unknown as PragmaRow
    return {
        storageBytes: (pageCount.page_count ?? 0) * (pageSize.page_size ?? 0),
        storedRecordCount: count,
        degraded: false,
    }
}

function transactionSync<TResult>(database: DatabaseSync, operation: () => TResult): TResult {
    database.exec("BEGIN IMMEDIATE")
    try {
        const result = operation()
        database.exec("COMMIT")
        return result
    } catch (error) {
        rollbackPreservingOriginal(database)
        throw error
    }
}

function rollbackPreservingOriginal(database: DatabaseSync): void {
    try {
        database.exec("ROLLBACK")
    } catch {
        // Preserve the original operation error.
    }
}

export const sqliteUnifyStoreRegistry = registry
