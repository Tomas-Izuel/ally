# ally — Connector de Notion: dev log (backend/shared)

> Documento del `backend-engineer`. Hermano de [`01-tasks.md`](./01-tasks.md) (spec de tareas) y
> [`00-architecture.md`](./00-architecture.md) (arquitectura aprobada). Una sección por tarea, en orden.
> Escrito para que un LLM sin contexto previo pueda retomar el slice desde acá.

---

## T1 — Contratos Zod base del connector (`@ally/contracts`)

**Estado:** implementado, test-first, `bun test` y `tsc --noEmit` en verde.

### Qué se hizo

- **Nuevo** `packages/contracts/src/connector.ts`: enums y shapes Zod del connector.
- **Nuevo** `packages/contracts/src/connector.test.ts`: tests escritos ANTES de la implementación
  (confirmado rojo por `Cannot find module './connector'` antes de crear el archivo; verde después).
- **Editado** `packages/contracts/src/index.ts`: agregado `export * from "./connector"` al barrel
  (única línea nueva, siguiendo el patrón ya usado para `./auth`).

Ningún otro archivo tocado. No se creó `NodeRole` (retirado por la enmienda E3 — no hay árbol de roles en
el modelo adoptado, ver arch §2/§6).

### Contrato expuesto (fuente única de verdad para T2 y para T8/T9)

Todo en `@ally/contracts` (barrel `packages/contracts/src/index.ts`):

```ts
export const ConnectorKind = z.enum(["notion", "gdrive"]);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

export const NodeType = z.enum(["page", "database", "folder", "file"]);
export type NodeType = z.infer<typeof NodeType>;

export const SubjectCandidate = z.object({
  id: z.string(),
  externalId: z.string(),
  title: z.string().nullable(),
  nodeType: NodeType,
  possiblyNested: z.boolean().optional(),
});
export type SubjectCandidate = z.infer<typeof SubjectCandidate>;

export const SubjectCandidatesResponse = z.object({
  candidates: z.array(SubjectCandidate),
});
export type SubjectCandidatesResponse = z.infer<typeof SubjectCandidatesResponse>;

export const SyncResult = z.object({
  topLevelSeen: z.number(),
  subjectsUpserted: z.number(),
  subjectsDeleted: z.number(),
  warnings: z.array(z.string()),
});
export type SyncResult = z.infer<typeof SyncResult>;

export const ConnectorSummary = z.object({
  id: z.string(),
  kind: ConnectorKind,
  workspaceName: z.string().nullable(),
  lastSyncedAt: z.iso.datetime().nullable(),
  disconnectedAt: z.iso.datetime().nullable(),
});
export type ConnectorSummary = z.infer<typeof ConnectorSummary>;
```

### Decisiones de naming/shape (siguiendo convenciones de `auth.ts`)

- **Doc comments por export**, citando la sección del arch doc que lo justifica y por qué el campo es
  nullable/optional — mismo estilo que `auth.ts` (ver sus comments sobre `SessionUser`/`SessionResponse`).
- **`SubjectCandidatesResponse` envuelve en `{ candidates: [...] }`** en vez de exportar un array pelado.
  Espejo exacto del patrón de `SessionResponse` (`{ user, session }`): nombrar la respuesta del endpoint
  por el recurso que envuelve, para que agregar campos (paginación, `nextCursor`, etc. en un slice futuro)
  sea aditivo y no rompa el contrato. `GET /api/connectors` (T9) en cambio SÍ es un array pelado
  (`ConnectorSummary[]`, según arch §5.1) — no se envuelve porque el arch doc lo especifica así
  explícitamente y no hay hoy un caso de paginación previsto para esa lista (pocos connectors por usuario).
- **`lastSyncedAt`/`disconnectedAt` como `z.iso.datetime().nullable()`**, igual que `createdAt`/`expiresAt`
  en `auth.ts` — strings ISO en el borde HTTP, nunca `Date` (Zod v4, `z.iso.datetime()` en vez del `z.string().datetime()` de v3).
- **`warnings: z.array(z.string())`** sin código estructurado — en este slice hay un solo tipo de warning
  (posible anidamiento, arch §2.5/§5.4); estructurar el código hoy sería sobre-ingeniería sin un segundo caso.
- **`id` es `z.string()` genérico** (no `z.uuid()`) en `SubjectCandidate`/`ConnectorSummary` — mismo criterio
  que `SessionUser.id` en `auth.ts` (el `id` de better-auth también es `string` libre, no UUID validado en
  el contrato). Mantiene el contrato desacoplado del tipo de PK que T2/T4 elijan en SQL.
- **`possiblyNested` es `.optional()`**, no `.nullable()` — es un flag que el backend agrega solo cuando la
  heurística dispara; su ausencia (`undefined`) es el caso común y distinto de "false explícito".

### Tests (`bun test` en `packages/contracts`)

- Archivo: `packages/contracts/src/connector.test.ts`.
- Cobertura: cada enum acepta sus valores válidos y rechaza uno inválido; cada shape acepta un objeto de
  ejemplo válido (incluyendo variantes con nullable en null y con optional presente/ausente) y rechaza
  objetos con campo faltante o enum interno inválido.
- Resultado: `29 pass / 0 fail / 35 expect() calls` corriendo `bun test` en `packages/contracts` (2 archivos:
  `auth.test.ts` preexistente + `connector.test.ts` nuevo). `tsc --noEmit` también en verde.
- Cómo correr: `cd packages/contracts && bun test` (o `bun test src/connector.test.ts` para solo este archivo).

### Fuera de alcance (respetado, no tocado)

- `NodeRole` — retirado por E3, no existe en este ni ningún otro archivo del package.
- Contratos de `unit`/`source`/`syllabus`/billing/atom.
- Input schemas del OAuth de Notion (llegan en T7).
- Cualquier migración o tabla de DB (T2 es la siguiente tarea y es quien crea los enums SQL —
  `connector_kind`/`node_type` — que deben espejar 1:1 estos enums Zod).
- `apps/*` — no se tocó nada fuera de `packages/contracts`.

### Follow-ups para T2

- T2 debe crear los enums SQL `connector_kind` y `node_type` con **exactamente** los mismos valores en el
  mismo orden lógico (`"notion"|"gdrive"` y `page|database|folder|file`) para mantener la réplica 1:1 que
  este contrato promete. No crear `node_role` en SQL tampoco (E3).

---

## T2 — Migración: enums + tabla `connector` + seed `notion`

**Estado:** implementado y aplicado a la Postgres local. **NO commiteado** — queda en el working tree para
revisión del usuario (instrucción explícita del coordinador). Primera migración de **dominio** del repo
(la `0000` es de auth, generada por better-auth).

### Qué se hizo

- **Nuevo** `packages/db/src/schema/connector.ts`: enums `connectorKind` (`pgEnum("connector_kind", ["notion","gdrive"])`)
  y `nodeType` (`pgEnum("node_type", ["page","database","folder","file"])`), y la tabla `connector`
  (`id uuid PK default gen_random_uuid()`, `kind connector_kind NOT NULL UNIQUE`, `name text` nullable,
  `created_at`/`updated_at timestamp` siguiendo el patrón exacto de `user` en `auth.ts`).
- **Editado** `packages/db/src/schema/index.ts`: agregado `export * from "./connector"` + actualizado el
  comment del barrel (ya no dice "domain tables still don't exist").
- **Nuevo** `packages/db/migrations/0001_spicy_paibok.sql` (generado por `drizzle-kit generate`, con UNA
  línea agregada a mano — ver "Extensión pgcrypto" abajo) + `migrations/meta/0001_snapshot.json` +
  `migrations/meta/_journal.json` actualizado (entry `idx: 1`).
- **Nuevo** `packages/db/src/seed.ts`: seed idempotente de la fila `connector` `kind='notion'`.
- **Editado** `packages/db/package.json`: script nuevo `db:seed`.
- **Editado** `packages/db/README.md`: sección "Seeding" nueva + nota sobre extensiones no gestionadas por
  drizzle-kit + actualización del bloque "Status".

Ningún otro archivo tocado. No se creó `node_role` (E3, igual que en T1). No se tocó `user_connector`,
`subject` ni `connector_secret` (T3/T4).

### El `.sql` generado (para revisión — contenido final tras el ajuste manual de pgcrypto)

```sql
CREATE EXTENSION IF NOT EXISTS "pgcrypto";--> statement-breakpoint
CREATE TYPE "public"."connector_kind" AS ENUM('notion', 'gdrive');--> statement-breakpoint
CREATE TYPE "public"."node_type" AS ENUM('page', 'database', 'folder', 'file');--> statement-breakpoint
CREATE TABLE "connector" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "connector_kind" NOT NULL,
	"name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "connector_kind_unique" UNIQUE("kind")
);
```

Ruta: `packages/db/migrations/0001_spicy_paibok.sql`.

### Decisiones (todas trazables a una convención existente o a un requisito explícito de la task)

1. **`kind` es `NOT NULL UNIQUE`, no solo `connector_kind` a secas.** La task doc (01-tasks.md) no lo pide
   explícitamente, pero sí pide "seed idempotente ... `ON CONFLICT DO NOTHING`" — sin una constraint única
   sobre `kind`, `ON CONFLICT DO NOTHING` no tiene nada contra qué chocar y el seed insertaría una fila
   nueva cada corrida (rompiendo la idempotencia que la propia task exige). `connector` es una tabla
   catálogo (una fila por kind), así que `UNIQUE(kind)` es la lectura correcta del requisito, no una
   ampliación de alcance. Documentado inline en `connector.ts`.
   - **Nota de proceso:** generé la migración una primera vez sin el `UNIQUE`, la apliqué a la DB local,
     noté el problema de idempotencia, y en vez de dejar dos migraciones (`0001` sin unique + `0002`
     agregándolo) revertí a mano la migración aplicada localmente (`DROP TABLE`/`DROP TYPE` + borrar la fila
     de `drizzle.__drizzle_migrations`), borré el `.sql`/snapshot generados, corregí el schema, y regeneré
     limpio. Nada de esto tocó Postgres de otra sesión ni se commiteó — es la Postgres local de
     docker-compose, y la migración nunca llegó a estar "revisada" antes del fix.
2. **Timestamps: `timestamp` sin timezone, NO `timestamptz`.** El mensaje del coordinador decía
   "timestamptz (seguí el patrón de auth.ts)" — pero el patrón real de `auth.ts` (`user.createdAt`/
   `updatedAt`) usa `timestamp("created_at")` **sin** `{ withTimezone: true }`, que en Postgres es
   `timestamp without time zone`, no `timestamptz`. La propia `01-tasks.md` (T2) tampoco menciona
   `timestamptz` — solo dice "timestamps". Prioricé "seguí el patrón de auth.ts" (instrucción explícita y
   más específica) sobre la palabra "timestamptz" del resumen del coordinador, para no introducir el primer
   tipo de columna inconsistente del repo. Si se prefiere `timestamptz` de verdad, es un cambio de una
   palabra en `connector.ts` + regenerar.
3. **`.defaultRandom()` para `id`, no `default(sql\`gen_random_uuid()\`)`.** Verificado contra la doc oficial
   de Drizzle (Context7, `/drizzle-team/drizzle-orm-docs`): `uuid().defaultRandom()` emite exactamente
   `DEFAULT gen_random_uuid()` en el SQL generado — confirmado en el `.sql` de arriba. Mismo resultado que
   pedía la task, sintaxis más idiomática que el escape hatch `sql`.
4. **`name` nullable, sin default.** La task doc solo dice `name text` (sin `NOT NULL`); lo dejé opcional —
   un connector kind podría no tener nombre de catálogo desde el día uno.
5. **Extensión `pgcrypto`:** no está en la migración `0000` (confirmado leyéndola — no tiene
   `CREATE EXTENSION`), así que se agrega acá. `drizzle-kit generate` **no** emite `CREATE EXTENSION` (no es
   parte del diffing de schema de Drizzle — confirmado, no es una tabla/columna), así que se agregó **a
   mano** como una línea al inicio del `.sql` generado, tal como indica la task ("agregala en esta
   migración") y como el README de `@ally/db` ya documentaba como escape hatch aceptable. Nota técnica: en
   Postgres 13+ `gen_random_uuid()` ya es nativo (no requiere `pgcrypto`) — la imagen local es
   `pgvector/pgvector:pg16` — pero se agrega igual porque la task lo pide explícitamente como criterio de
   aceptación, y es barato/idempotente (`IF NOT EXISTS`) y potencialmente útil para T4 (`connector_secret`,
   que puede necesitar funciones cripto).
6. **Seed como script aparte (`src/seed.ts`), no como parte de la migración SQL.** Los seeds de datos no
   pertenecen al pipeline `generate → review → migrate` (eso es para *schema*, no *data*) — mismo criterio
   que documenté en el README nuevo. `db:seed` es un script `package.json` nuevo, mismo patrón que
   `db:generate`/`db:migrate` ya existentes.

### Migración aplicada a Postgres local — verificación

- Postgres local (`docker-compose.yml`, contenedor `ally-postgres-1`) ya tenía la migración `0000` (auth)
  aplicada de una sesión anterior — confirmado vía
  `select * from drizzle.__drizzle_migrations` (1 fila, tag `0000_wakeful_captain_cross`) antes de tocar nada.
- `pnpm --filter @ally/db db:generate` → `migrations/0001_spicy_paibok.sql` (contenido arriba, ya con el
  ajuste manual de `pgcrypto`).
- `pnpm --filter @ally/db db:migrate` → aplicó sin error (`migrations applied successfully!`).
- Verificado por inspección directa de Postgres (`psql` dentro del contenedor):
  - `\d connector` → columnas y tipos exactos al `.sql`, más `connector_kind_unique UNIQUE CONSTRAINT btree (kind)`.
  - `select typname, enumlabel, enumsortorder from pg_type join pg_enum ...` → confirma **orden exacto**:
    `connector_kind`: `notion`(1), `gdrive`(2); `node_type`: `page`(1), `database`(2), `folder`(3), `file`(4).
    **Coincide 1:1, mismo orden, con `ConnectorKind`/`NodeType` de T1 en `@ally/contracts`.**
  - `select extname from pg_extension where extname='pgcrypto'` → 1 fila, extensión presente.
- Seed: `pnpm --filter @ally/db db:seed` corrido dos veces seguidas —
  1ª corrida: `seeded connector kind=notion (id=1bae5123-...)`.
  2ª corrida: `connector kind=notion already present, skipped` (0 inserts, confirmado por
  `select id, kind, name, created_at from connector` → **1 sola fila** tras las dos corridas).
- `bun run typecheck` (tsc --noEmit) y `bun test` (suite existente de `@ally/db`, `index.test.ts`) en verde
  tanto antes como después de la migración.

### Fuera de alcance (respetado, no tocado)

- `user_connector`, `subject`, `connector_secret` — T3/T4.
- `node_role` — retirado por E3, no existe en ningún archivo.
- `apps/*` — no tocado.

### Commit

**No se commiteó nada** — instrucción explícita del coordinador. `git log` sin cambios; todo queda en el
working tree (`git status --short` lista `packages/contracts/*`, `packages/db/README.md`,
`packages/db/migrations/meta/_journal.json`, `packages/db/package.json`, `packages/db/src/schema/index.ts`
como modificados, y `packages/db/migrations/0001_spicy_paibok.sql` + `migrations/meta/0001_snapshot.json` +
`packages/db/src/schema/connector.ts` + `packages/db/src/seed.ts` como nuevos) para que el usuario revise a
ojo antes de commitear.

### Follow-ups para T3

- T3 (`user_connector`) referencia `connector.id` (FK) y `user.id` (FK `text`, cascade) — ambas tablas ya
  existen y están migradas en la Postgres local, listas para la siguiente migración.
- El `kind` único de `connector` significa que T3/T8 pueden resolver el `connector_id` de Notion con un
  simple `SELECT id FROM connector WHERE kind='notion'` (sembrado por este seed) en vez de hardcodear un UUID.

---

## T3 — Migración: tabla `user_connector`

**Estado:** implementado y aplicado a la Postgres local. **NO commiteado** — working tree para revisión
del usuario (instrucción explícita del coordinador, igual que T2).

### Corrección de spec aplicada (instrucción del coordinador, verificada contra el data-model)

`01-tasks.md` (Rev 2, T3) lista `strategy_name`/`strategy_version` "por compatibilidad con el data-model".
Releí `docs/architecture/01-data-model.md` §2 (`user_connector [ESPEJO/config]`) y su changelog de
enmiendas Rev 3: la fila `E3` dice explícitamente *"se eliminan `strategy_name` y `strategy_version` (no
hay strategy engine)... El pipeline Rev 2 de Notion (`01-tasks.md` T3) los listaba 'por compatibilidad'; ya
no son necesarios y pueden omitirse en la migración."* Es una corrección textual del propio data-model
maestro al pipeline específico — **no incluí esas dos columnas**. Confirmado antes de escribir código.

### Qué se hizo

- **Editado** `packages/db/src/schema/connector.ts` (mismo archivo que T2, agrupa el dominio `connector`
  igual que `auth.ts` agrupa el suyo): agregada la tabla `userConnector` + imports nuevos (`sql` de
  `drizzle-orm`; `index`, `uniqueIndex` de `drizzle-orm/pg-core`; `user` de `./auth` para la FK).
- **Nuevo** `packages/db/migrations/0002_milky_korvac.sql` (generado por `drizzle-kit generate`, **sin**
  ajustes manuales esta vez — a diferencia de T2, no hace falta ninguna extensión nueva) +
  `migrations/meta/0002_snapshot.json` + `migrations/meta/_journal.json` actualizado (entry `idx: 2`).

Ningún otro archivo tocado. No se creó `strategy_name`/`strategy_version` (ver corrección arriba). No se
tocó `subject` ni `connector_secret` (T4), ni lógica OAuth/`SecretStore` (T6/T7), ni `apps/*`.

### El `.sql` generado (para revisión, sin editar a mano)

Ruta: `packages/db/migrations/0002_milky_korvac.sql`.

```sql
CREATE TABLE "user_connector" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"connector_id" uuid NOT NULL,
	"credentials_ref" text NOT NULL,
	"sync_cursor" text,
	"workspace_id" text,
	"workspace_name" text,
	"last_synced_at" timestamp,
	"disconnected_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_connector" ADD CONSTRAINT "user_connector_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_connector" ADD CONSTRAINT "user_connector_connector_id_connector_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connector"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_connector_userId_idx" ON "user_connector" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_connector_active_unique" ON "user_connector" USING btree ("user_id","connector_id","workspace_id") WHERE "user_connector"."disconnected_at" IS NULL;
```

### Decisiones

1. **Partial unique index, no `UNIQUE` constraint plano.** Postgres no permite un `WHERE` en una
   constraint `UNIQUE` — solo en un índice. Usé `uniqueIndex(...).on(...).where(sql\`...\`)` (sintaxis
   confirmada contra la doc oficial de Drizzle vía Context7, `/drizzle-team/drizzle-orm-docs`) en vez de
   `unique(...)`. El `.where()` referencia la columna vía `table.disconnectedAt` (no un string a mano), así
   Drizzle la resuelve al nombre SQL correcto.
2. **`connector_id` FK sin `onDelete` explícito** (→ `NO ACTION`, el default). Ni la task doc ni el
   data-model piden cascade acá — solo `user_id` lo pide explícitamente (borrar un usuario debe arrastrar
   sus conexiones; borrar un `connector` de catálogo, en cambio, nunca debería pasar en producción y si
   pasa, mejor que falle ruidosamente que arrastre borrados silenciosos).
3. **Timestamps: `timestamp` sin tz, otra vez.** El data-model maestro (§2, `user_connector`) etiqueta
   `last_synced_at`/`disconnected_at`/`created_at`/`updated_at` como `timestamptz`, pero el mensaje del
   coordinador reafirmó la decisión tomada en T2: `timestamp` sin tz es la convención de dominio para esta
   y las próximas tablas. Seguí esa decisión (documentada inline en el comment de `userConnector`), no la
   etiqueta del data-model doc.
4. **`user_connector.ts` en el mismo archivo `connector.ts`**, no un módulo nuevo — mismo criterio que
   `auth.ts` (un archivo por dominio, no por tabla). El barrel (`schema/index.ts`) ya cubre esto sin
   cambios (`export * from "./connector"` ya estaba desde T2).
5. **Índice `(user_id)` como `index()` plano**, separado del `uniqueIndex` parcial — sirve para lookups por
   usuario en general (`GET /api/connectors`, T9), mientras que el unique parcial es específicamente la
   regla de negocio "no dos conexiones activas al mismo workspace".

### Migración aplicada a Postgres local — verificación

- `pnpm --filter @ally/db db:generate` → `migrations/0002_milky_korvac.sql` (arriba, sin ediciones
  manuales) → `pnpm --filter @ally/db db:migrate` → `migrations applied successfully!`.
- **`user_id` es `text`:** confirmado por `\d user_connector` en `psql` — columna `user_id | text | not
  null`.
- **FK cascade:** confirmado en `\d user_connector` → `"user_connector_user_id_user_id_fk" FOREIGN KEY
  (user_id) REFERENCES "user"(id) ON DELETE CASCADE`.
- **Unique parcial:** confirmado en `\d user_connector` → `"user_connector_active_unique" UNIQUE, btree
  (user_id, connector_id, workspace_id) WHERE disconnected_at IS NULL`.
- **Verificación funcional** (no solo de catálogo): corrí un bloque `psql` envuelto en
  `BEGIN; ... ROLLBACK;` (nada quedó persistido) que probó, contra la Postgres local real:
  1. Insertar una fila activa `user_connector` para un usuario de prueba + el `connector` `notion` sembrado
     en T2, `workspace_id='workspace-abc'`.
  2. Insertar una **segunda** fila activa con la misma tripleta `(user_id, connector_id, workspace_id)` →
     **rechazada** (`unique_violation`, capturado con `EXCEPTION WHEN unique_violation`), confirmando que el
     índice parcial sí actúa como constraint activo.
  3. `UPDATE ... SET disconnected_at = now()` sobre la primera fila (soft-disconnect) y luego insertar la
     misma tripleta de nuevo → **aceptada** (2 filas totales), confirmando que un workspace se puede
     reconectar tras desconectarlo, tal como pide la task.
  4. `DELETE FROM "user"` del usuario de prueba → las 2 filas `user_connector` desaparecieron (cascade),
     confirmado con `SELECT count(*)` → `0`.
  5. `ROLLBACK` — verificado después con `SELECT count(*)` que no quedó ninguna fila de prueba ni en
     `user` ni en `user_connector`, y que el `connector` sembrado en T2 sigue en 1 fila.
- `bun run typecheck` (tsc --noEmit) y `bun test` (suite existente de `@ally/db`) en verde antes y después.

### Fuera de alcance (respetado, no tocado)

- `subject`, `connector_secret` — T4.
- Lógica OAuth/`SecretStore` — T6/T7.
- `strategy_name`/`strategy_version` — omitidas por la corrección de spec (ver arriba).
- `apps/*` — no tocado.

### Commit

**No se commiteó nada** — instrucción explícita del coordinador, igual que T2. `git log` sin cambios
(`8b0d1cb` sigue siendo HEAD). Nuevo en el working tree: `packages/db/migrations/0002_milky_korvac.sql`,
`packages/db/migrations/meta/0002_snapshot.json`; modificado: `packages/db/src/schema/connector.ts`,
`packages/db/migrations/meta/_journal.json`.

### Follow-ups para T4

- T4 (`subject` + `connector_secret`) referencia `user_connector.id` (FK) — ya migrada y lista.
- `connector_secret` va a necesitar las mismas primitivas cripto que motivaron mantener `pgcrypto` en T2
  (aunque PG16 no lo requiera para `gen_random_uuid()`, puede ser útil si T6 decide usar alguna función de
  `pgcrypto` directamente en SQL en vez de solo AES-GCM en la capa de aplicación — a confirmar en T6).

---

## T4 — Migración: tablas `subject` (slim) + `connector_secret`

**Estado:** implementado y aplicado a la Postgres local. **NO commiteado** — working tree para revisión
del usuario. Con esta, quedan aplicadas las **3 migraciones de dominio del slice** (T2 `connector`, T3
`user_connector`, T4 `subject`+`connector_secret`); sigue T5 (`connector-core`, sin código de app, solo
interfaces).

### Qué se hizo

- **Editado** `packages/db/src/schema/connector.ts` (mismo archivo de dominio, tercera vez): agregadas
  `subject` y `connectorSecret` + imports nuevos (`boolean`, `check`, `integer`, `unique` de
  `drizzle-orm/pg-core`).
- **Nuevo** `packages/db/migrations/0003_tense_sabretooth.sql` (generado, sin ediciones manuales) +
  `migrations/meta/0003_snapshot.json` + `migrations/meta/_journal.json` actualizado (entry `idx: 3`).

Ningún otro archivo tocado. Sin `hierarchy_node` (retirada, E3). No se tocó lógica OAuth/cifrado (T6/T7),
`unit`/`source`/`syllabus`/`atom` (fases futuras), ni `apps/*`.

### El `.sql` generado (para revisión, sin editar a mano)

Ruta: `packages/db/migrations/0003_tense_sabretooth.sql`.

```sql
CREATE TABLE "connector_secret" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_connector_id" uuid NOT NULL,
	"ciphertext" text NOT NULL,
	"iv" text NOT NULL,
	"auth_tag" text NOT NULL,
	"key_id" text NOT NULL,
	"scheme_version" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "connector_secret_user_connector_unique" UNIQUE("user_connector_id")
);
--> statement-breakpoint
CREATE TABLE "subject" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"user_connector_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"external_parent_id" text,
	"node_type" "node_type" NOT NULL,
	"name" text NOT NULL,
	"imported" boolean DEFAULT false NOT NULL,
	"processing_status" text DEFAULT 'pending' NOT NULL,
	"last_synced_at" timestamp,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "subject_user_connector_external_unique" UNIQUE("user_connector_id","external_id"),
	CONSTRAINT "subject_processing_status_check" CHECK ("subject"."processing_status" in ('pending','discovering','inferring','embedding','matching','ready','error'))
);
--> statement-breakpoint
ALTER TABLE "connector_secret" ADD CONSTRAINT "connector_secret_user_connector_id_user_connector_id_fk" FOREIGN KEY ("user_connector_id") REFERENCES "public"."user_connector"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject" ADD CONSTRAINT "subject_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject" ADD CONSTRAINT "subject_user_connector_id_user_connector_id_fk" FOREIGN KEY ("user_connector_id") REFERENCES "public"."user_connector"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subject_userConnectorId_idx" ON "subject" USING btree ("user_connector_id") WHERE "subject"."deleted_at" IS NULL;
```

### Decisiones

1. **`node_type` y `name` `NOT NULL` en `subject`** — el mensaje del coordinador para T4 no repitió
   explícitamente "NOT NULL" en esas dos líneas (sí lo hizo para `external_id`/`imported`), pero
   `docs/architecture/01-data-model.md` §3 (la fuente canónica citada para esta tarea) las marca `NOT NULL`
   sin ambigüedad. Seguí el data-model. **Implicancia para T8:** `discoverSubjects` va a tener que resolver
   un `name` no-nulo antes de insertar (p.ej. fallback `"Untitled"` si Notion no devuelve título) — el
   contrato Zod `SubjectCandidate.title` (T1) se mantiene `nullable` a propósito porque es la forma en la
   que el conector *recibe* el título crudo de Notion, distinta de cómo se *persiste* en `subject.name`.
   Documentado acá como follow-up explícito para T8, no lo resolví yo (fuera de alcance de T4).
2. **`processing_status` como `text` + `CHECK`, no el enum SQL completo** — tal como pide la task doc y el
   data-model §0 (que además documenta el enum "fuente" con los 7 valores para cuando se promueva). Valores
   del CHECK con el rename de E3 ya aplicado (`mapping`→`discovering`): `pending|discovering|inferring|
  embedding|matching|ready|error`. Verificado en Postgres que el CHECK realmente rechaza un valor inválido
   (ver "Verificación funcional" abajo).
3. **`UNIQUE(user_connector_id, external_id)` es un constraint plano** (`unique()`), **no** un índice parcial
   con `WHERE deleted_at IS NULL` — a diferencia del índice de performance
   (`subject_userConnectorId_idx`, que sí es parcial). Es intencional: el upsert idempotente de T8 debe
   chocar contra la fila **aunque esté soft-deleted**, para poder "revivirla" (`UPDATE ... SET deleted_at =
   NULL`) en vez de crear una fila duplicada cuando una materia reaparece en un re-sync. Confirmado con el
   test funcional (ver abajo): el segundo insert con el mismo `external_id` actualizó la fila existente en
   vez de crear una segunda.
4. **`connector_secret`: las 5 columnas de payload son `NOT NULL`** — un `connector_secret` solo se escribe
   como una unidad atómica desde `SecretStore.put` (T6); no existe un estado parcial válido (ciphertext sin
   iv, por ejemplo, sería un bug, no un dato legítimo).
5. **`connector_secret`: agregué `UNIQUE(user_connector_id)`** — la task doc me pidió evaluar esto
   explícitamente contra cómo T6 va a usar `put`/`get`. Razonamiento (documentado también inline en el
   schema para que T6 lo confirme o lo objete): `credentials_ref` vive en `user_connector` y nada en el
   diseño de T7/T8 describe actualizar ese puntero tras el OAuth callback inicial — el refresh de token
   (T8, `grant_type=refresh_token` ante 401) re-autentica la **misma** conexión, no crea una nueva. Eso
   implica que `SecretStore.put` en un refresh debe hacer `UPDATE` en la fila existente (mismo `id`, mismo
   `credentials_ref`), no insertar una segunda — así que "como mucho una fila por `user_connector_id`" es el
   único estado válido, y el constraint lo hace exigible en vez de solo asumido. Si T6 diseña `put` distinto
   (p.ej. siempre inserta y rota el ref), este constraint hay que revisarlo ahí — dejé la nota explícita en
   el comment del schema para que no se pierda esa dependencia entre tareas.
6. **Timestamps: `timestamp` sin tz, tercera vez.** Reafirmado por el coordinador para T4; igual que T2/T3,
   diverge a propósito de la etiqueta `timestamptz` de `docs/architecture/01-data-model.md` §3.
7. **Ownership real vía `user_connector_id` (cascade), `user_id` desnormalizado.** Documentado inline: un
   `subject` no puede existir sin su `user_connector`, así que esa es la FK que cascadea; `user_id` es la
   columna de tenant desnormalizada que exige D4 (multi-tenant) en toda tabla de dominio, pero no es la
   ruta de integridad referencial primaria.

### Migración aplicada a Postgres local — verificación

- `pnpm --filter @ally/db db:generate` → `migrations/0003_tense_sabretooth.sql` (arriba, sin ediciones
  manuales) → `pnpm --filter @ally/db db:migrate` → `migrations applied successfully!`.
- **Sin `hierarchy_node_id`:** confirmado por inspección del `.sql` y de `\d subject` — la columna no existe
  en ningún lado.
- **FKs cascade:** confirmado en `\d subject` → `subject_user_id_user_id_fk ... ON DELETE CASCADE` y
  `subject_user_connector_id_user_connector_id_fk ... ON DELETE CASCADE`; en `\d connector_secret` →
  `connector_secret_user_connector_id_user_connector_id_fk ... ON DELETE CASCADE`.
- **CHECK:** confirmado en `\d subject` → `subject_processing_status_check CHECK (processing_status = ANY
  (ARRAY[...7 valores...]))`.
- **Unique + índice parcial:** confirmado en `\d subject` → `subject_user_connector_external_unique UNIQUE
  CONSTRAINT btree (user_connector_id, external_id)` (plano) y `subject_userConnectorId_idx btree
  (user_connector_id) WHERE deleted_at IS NULL` (parcial, separado).
- **`connector_secret` unique:** confirmado en `\d connector_secret` →
  `connector_secret_user_connector_unique UNIQUE CONSTRAINT btree (user_connector_id)`.
- **Verificación funcional** (bloque `psql` con `BEGIN; ... ROLLBACK;`, nada quedó persistido — confirmado
  después con conteos en 0 salvo el seed de T2): usando el `user`/`user_connector` de prueba de T3 más un
  `id` fijo para el `user_connector`:
  1. Insert de `subject` (`external_id='page-abc'`) vía `INSERT ... ON CONFLICT (user_connector_id,
     external_id) DO UPDATE` → 1 fila.
  2. **Mismo `external_id` insertado de nuevo** (simulando un re-sync) con un `name` distinto → **sigue
     siendo 1 sola fila**, y el `name` quedó actualizado al segundo valor (`"Cálculo I (renamed)"`) —
     confirma el upsert idempotente sobre el `UNIQUE(user_connector_id, external_id)`.
  3. `UPDATE subject SET deleted_at = now()` (soft-delete, simula P10) — la fila sigue existiendo y sigue
     ocupando la unique key (tal como exige el diseño, ver decisión #3).
  4. Insert con `processing_status='not-a-real-status'` → **rechazado** (`check_violation`, capturado con
     `EXCEPTION WHEN check_violation`), confirmando que el CHECK constraint es real.
  5. Insert de un segundo `connector_secret` para el mismo `user_connector_id` → **rechazado**
     (`unique_violation`), confirmando `UNIQUE(user_connector_id)`.
  6. `DELETE FROM user_connector` (la conexión) → **0 filas** restantes tanto en `subject` como en
     `connector_secret` para ese `user_connector_id` — confirma que ambas cascadean correctamente desde
     `user_connector`, no solo desde `user`.
  7. `ROLLBACK` — verificado después que `user`/`user_connector`/`subject`/`connector_secret` volvieron a 0
     filas de prueba, y `connector` sigue en 1 fila (el seed de T2, intacto).
- `bun run typecheck` (tsc --noEmit) y `bun test` (suite existente de `@ally/db`) en verde antes y después.

### Fuera de alcance (respetado, no tocado)

- `hierarchy_node` — retirada (E3), no existe.
- `unit`/`source`/`syllabus`/`atom` — fases futuras, no tocadas.
- Lógica de cifrado del `SecretStore` — T6 (acá solo el schema que la va a respaldar).
- `apps/*` — no tocado.

### Commit

**No se commiteó nada.** `git log` sin cambios (`8b0d1cb` sigue siendo HEAD). Nuevo en el working tree:
`packages/db/migrations/0003_tense_sabretooth.sql`, `packages/db/migrations/meta/0003_snapshot.json`;
modificado: `packages/db/src/schema/connector.ts`, `packages/db/migrations/meta/_journal.json`.

### Follow-ups para T5+

- **Para T8 (discoverSubjects):** resolver `subject.name` no-nulo con un fallback razonable cuando Notion no
  da título (ver decisión #1). El contrato `SubjectCandidate.title` sigue nullable a nivel wire; la
  resolución del fallback es responsabilidad de la capa de persistencia (T8), no del contrato (T1) ni del
  schema (T4).
- **Para T6 (SecretStore):** confirmar que `put` en el camino de refresh hace `UPDATE` in-place sobre el
  `connector_secret` existente (mismo `id`/`credentials_ref`), no un insert nuevo — el `UNIQUE(user_connector_id)`
  de T4 asume esto (ver decisión #5). Si T6 necesita un diseño distinto (rotar el `id`/ref), esta constraint
  debe revisarse ahí, no ignorarse.
- Con T2+T3+T4 aplicadas, el schema completo del slice (`connector`, `user_connector`, `subject`,
  `connector_secret`) ya está en la Postgres local — T5 (`connector-core`, interfaces sin implementación) no
  depende de más migraciones.

---

## T5 — `packages/connector-core`: interfaces (tipos, sin implementación)

**Estado:** implementado, test-first (a nivel de tipos), `bun test` y `tsc --noEmit` en verde. **NO
commiteado.** Package nuevo, cero código de implementación real — solo el molde + interfaces.

### Qué se hizo

- **Nuevo** `packages/connector-core/package.json` (`@ally/connector-core`, `workspace:*` → `@ally/contracts`)
  — copiado del molde exacto de `packages/contracts`/`packages/intelligence` (mismos scripts
  `typecheck`/`test`, mismas `devDependencies`).
- **Nuevo** `packages/connector-core/tsconfig.json` — idéntico byte a byte al de los otros packages
  (confirmado con `diff`).
- **Nuevo** `packages/connector-core/src/types.ts` — `ConnectorCredentials`, `DiscoveredSubject`,
  `Connector`, `SecretStore`.
- **Nuevo** `packages/connector-core/src/types.test.ts` — test-first, ver "Test-first" abajo.
- **Nuevo** `packages/connector-core/src/index.ts` — barrel, `export * from "./types"`.
- **Nuevo** `packages/connector-core/README.md`.
- **Efecto lateral esperado:** `pnpm install` (necesario para que `tsc` del nuevo package resuelva
  `@ally/contracts` vía el symlink del workspace) tocó `pnpm-lock.yaml` — solo linkea el package nuevo, no
  cambia ninguna versión de dependencia externa.

Ningún otro archivo tocado. Cero implementación de Notion (T7/T8), cero implementación de `SecretStore`
(T6), sin `HierarchyStrategy` (retirada por E3), sin dependencia de Hono ni del SDK de Notion.

### Firmas finales

```ts
export interface ConnectorCredentials {
  accessToken: string;
  refreshToken?: string;
  workspaceId?: string;
  workspaceName?: string;
  raw?: Record<string, unknown>;
}

export interface DiscoveredSubject {
  externalId: string;
  externalParentId: string | null;
  nodeType: NodeType;          // de @ally/contracts
  title: string | null;
  possiblyNested?: boolean;
  raw?: Record<string, unknown>;
}

export interface Connector {
  readonly kind: ConnectorKind;                                             // de @ally/contracts
  buildAuthorizationUrl(input: { state: string; redirectUri: string }): string;
  exchangeCode(input: { code: string; redirectUri: string }): Promise<ConnectorCredentials>;
  refresh?(credentials: ConnectorCredentials): Promise<ConnectorCredentials>;
  listTopLevel(credentials: ConnectorCredentials): AsyncIterable<DiscoveredSubject>;
}

export interface SecretStore {
  put(credentials: ConnectorCredentials, ref?: string): Promise<string>;
  get(ref: string): Promise<ConnectorCredentials>;
  delete(ref: string): Promise<void>;
}
```

### La decisión pedida explícitamente: `SubjectCandidate` vs. shape pre-persistencia

**Resolución: tipo nuevo, `DiscoveredSubject`, vive en `connector-core` (no en `@ally/contracts`), NO se
reusa `SubjectCandidate`.**

Justificación:
1. **Shapes distintos por una razón estructural, no cosmética.** `SubjectCandidate` (T1,
   `@ally/contracts`) carga `id` — la PK que Postgres asigna recién al hacer el upsert de `subject`
   (T4/T8). `listTopLevel` corre **antes** de cualquier escritura a DB. Reusar `SubjectCandidate` acá
   forzaría o (a) un `id` falso/inventado en memoria (una mentira sobre qué representa el campo), o (b)
   volver `id` opcional en el contrato de wire — debilitando ese tipo para **todo** consumidor
   (`apps/web` incluido) para acomodar un estado interno del backend que ningún frontend ve jamás.
2. **Dirección de dependencia = el flujo real.** T8's `discoverSubjects` toma `DiscoveredSubject[]` (o,
   con la firma final, un `AsyncIterable<DiscoveredSubject>`), hace upsert de `subject`, y **recién
   después** produce `SubjectCandidate`s (con `id`) para el `SubjectCandidatesResponse` de T9. Es un
   mapeo unidireccional: pre-persistencia → persistencia → wire. Que existan dos tipos distintos para
   dos estados distintos del dato es correcto, no redundante.
3. **Dónde vive:** `connector-core`, no `contracts`. `@ally/contracts` es específicamente el lugar de
   contratos de **wire/HTTP** compartidos con `apps/web` (así lo dice el propio CLAUDE.md: "shared Zod
   schemas... consumed by both api and web"). `DiscoveredSubject` **nunca** cruza el límite HTTP — es
   vocabulario interno de la abstracción del conector, consumido únicamente por la futura impl de T8
   dentro de `apps/api`. Ponerlo en `contracts` sería exponerlo a un consumidor (`apps/web`) que jamás lo
   necesita.
4. **Nombre deliberadamente distinto del pseudocódigo del arch doc.** El arch doc (§5.3) nombra esta
   misma idea `SubjectCandidate` en su pseudocódigo — pero ese nombre ya está tomado por el contrato Zod
   de T1 con un significado distinto (la fila persistida). Usar el mismo nombre para dos shapes
   distintos en el mismo codebase sería una trampa esperando pasar (imports ambiguos, refactors que
   mezclan uno con otro). Elegí `DiscoveredSubject` (nombre sugerido por el propio coordinador) y lo dejé
   documentado inline en el comment del tipo.

### `listTopLevel`: `AsyncIterable`, no `Promise<array>`

El mensaje del coordinador sugería "`Promise<...>` de los candidatos descubiertos", pero el arch doc (§5.3,
ya aprobado) fija explícitamente `listTopLevel(creds): AsyncIterable<SubjectCandidate>`. Prioricé la firma
ya aprobada en la arquitectura (mismo criterio que en T2/T3/T4: cuando el resumen del coordinador y un doc
más específico difieren, gana el doc más específico/aprobado) — y además tiene una justificación técnica
propia, no solo "porque el doc lo dice": `POST /v1/search` de Notion pagina por cursor y tiene rate limit
(~3 rps, 429+`Retry-After`, T8). Un `AsyncIterable` deja que la impl concreta (T8) throttlee entre páginas y
que `discoverSubjects` consuma/haga upsert incrementalmente, en vez de forzar a toda implementación a
bufferear el workspace completo en memoria antes de devolver nada. Documentado inline en el comment de
`Connector`.

### `SecretStore.put`: resuelve el follow-up abierto de T4

El arch doc (§5.3) escribe `put(ref, creds)` en su pseudocódigo — `ref` primero. En TypeScript real un
parámetro opcional no puede preceder a uno obligatorio, así que quedó `put(credentials, ref?)`. Mismo
significado: pasar un `ref` **existente** → actualiza esa fila en el lugar (el camino de refresh de token:
`Connector.refresh` devuelve credenciales nuevas para la **misma** conexión, nunca crea una nueva); omitir
`ref` → crea un secreto nuevo y devuelve su ref recién generado. Esto **resuelve explícitamente** el
follow-up que dejé abierto en el dev log de T4 sobre si `SecretStore.put` en el camino de refresh hace
`UPDATE` in-place — la firma ahora lo deja inequívoco a nivel de interfaz; T6 debe implementarlo así para
que se sostenga el `UNIQUE(user_connector_id)` de `connector_secret`.

### Test-first (patrón de type-testing elegido)

El repo no tiene una librería de type-testing (`tsd`/`expect-type`) ni un patrón `.test-d.ts` previo. Elegí
el mínimo que sí existe en todo el repo: el par `bun test` + `tsc --noEmit` (`typecheck`), ya establecido
como scripts gemelos en cada package. `src/types.test.ts` construye objetos fake **tipados explícitamente**
como cada interfaz exportada (`fakeConnector: Connector`, `fakeSecretStore: SecretStore`, etc.) con
aserciones de runtime triviales sobre esos fakes.

**Cómo se dividen las garantías:**
- **`bun test`** prueba que los fakes se comportan como dice su tipo declarado (ej. `listTopLevel` sí itera
  con `for await`, `put` sí devuelve el `ref` esperado según se pase o no) — Bun **no** type-chequea en
  runtime (confirmado: los `import type` se borran al transpilar, así que `bun test` pasó igual incluso con
  `types.ts` temporalmente ausente).
- **`bun run typecheck`** es el gate real contra drift de forma — confirmado moviendo `types.ts` fuera del
  package: `tsc --noEmit` falló con `Cannot find module './types'` (rojo real, en `index.ts` y en
  `types.test.ts`), y al restaurar `types.ts` volvió a verde limpio. Cualquier cambio futuro de forma en una
  interfaz (campo renombrado, método con otra firma) rompe la asignación del fake object literal
  correspondiente y `tsc` lo va a señalar con el número de línea exacto.

**Test-first real, no solo nominal:** escribí `types.test.ts` primero, **moví `types.ts` a un archivo
temporal fuera del package**, confirmé el rojo (`tsc --noEmit` → 2 errores `Cannot find module './types'` +
varios `implicitly has an 'any' type'` derivados de esa ausencia), y recién ahí restauré `types.ts` y
confirmé verde — mismo rigor que el `bun test` real-rojo-antes-de-escribir de T1, adaptado a que acá "rojo"
es un fallo de compilación, no de aserciones en runtime (correcto para una tarea "sin lógica").

### Resultado

```
cd packages/connector-core
bun run typecheck   → limpio (tsc --noEmit sin errores)
bun test             → 13 pass / 0 fail / 18 expect() calls
```

Y no rompió nada existente: `packages/contracts` (29 pass) y `packages/db` (1 pass) siguen en verde tras el
`pnpm install` que linkeo el package nuevo.

### Fuera de alcance (respetado, no tocado)

- Implementación concreta de Notion (`Connector` real) — T7/T8.
- Implementación de `SecretStore` contra `connector_secret` — T6.
- `HierarchyStrategy` — retirada por E3, no existe.
- Cualquier dependencia de Hono o del SDK de Notion — `connector-core` solo depende de
  `@ally/contracts` (vía `import type`, sin costo de runtime).
- `apps/*` — no tocado.

### Commit

**No se commiteó nada.** `git log` sin cambios (`8b0d1cb` sigue siendo HEAD). Nuevo en el working tree:
todo `packages/connector-core/`; modificado: `pnpm-lock.yaml` (efecto lateral de linkear el package nuevo
al workspace, necesario para que `tsc` resuelva `@ally/contracts`).

### Follow-ups para T6/T7/T8

- **T6** debe implementar `SecretStore` contra `connector_secret` respetando el contrato `put(creds, ref?)`
  recién fijado: `ref` presente → `UPDATE` de esa fila; `ref` ausente → `INSERT` + devolver el nuevo
  `secret://connector/{id}`. Esto es lo que sostiene `UNIQUE(user_connector_id)` de T4.
- **T7/T8** implementan `Connector` para Notion contra esta interfaz exacta — en particular,
  `listTopLevel` debe devolver un `AsyncIterable<DiscoveredSubject>` real (generador async que
  pagina/throttlea internamente), no un array ya resuelto.
- **T8** mapea `DiscoveredSubject` → fila `subject` → (tras upsert) `SubjectCandidate` — y ahí es donde debe
  resolver el fallback de `name` no-nulo (follow-up ya anotado en T4) a partir de
  `DiscoveredSubject.title` (que sí puede ser `null`).

---

## T6 — `SecretStore`: impl dev (AES-256-GCM) contra `connector_secret`

**Estado:** implementado, test-first, `bun test` (unit + integración contra Postgres real) y
`tsc --noEmit` en verde. **NO commiteado.**

### Qué se hizo

- **Nuevo** `packages/connector-core/src/env.ts` — env fail-fast (Zod) para `CONNECTOR_SECRET_KEY`.
- **Nuevo** `packages/connector-core/src/env.test.ts` — test-first (rojo real confirmado moviendo `env.ts`
  antes de restaurarlo, mismo patrón que T5).
- **Nuevo** `packages/connector-core/src/secret-store.ts` — `AesGcmSecretStore` (impl de `SecretStore`) +
  `createDevSecretStore()` (factory que la conecta a `@ally/db` real + `process.env`).
- **Nuevo** `packages/connector-core/src/secret-store.test.ts` — test-first (rojo real: `Cannot find
  module './secret-store'` confirmado antes de escribir la impl), integración contra la Postgres local.
- **Editado** `packages/connector-core/src/types.ts` — **una** modificación a la interfaz `SecretStore` de
  T5 (`put` gana un parámetro `userConnectorId` obligatorio) — ver "Cambio a la interfaz de T5" abajo.
- **Editado** `packages/connector-core/src/types.test.ts` — fakes de `SecretStore` actualizados a la nueva
  firma (sin cambiar el resto del archivo).
- **Editado** `packages/connector-core/src/index.ts` — barrel ahora también `export * from
  "./secret-store"`.
- **Editado** `packages/connector-core/package.json` — dependencias nuevas: `@ally/db` (workspace),
  `drizzle-orm` (uso directo de `eq`/`and`, no solo transitivo vía `@ally/db`), `zod` (env).
- **Nuevo** `packages/connector-core/.env.example`.
- **Editado** `packages/connector-core/README.md` — reescrito para cubrir T5+T6 (layout, ubicación de la
  impl, el cambio de firma, el esquema de cifrado, la costura KMS de prod, rotación de claves, testing).

Ningún otro archivo tocado. Sin impl de Notion (T7/T8), sin KMS real, sin `apps/web`.

### Ubicación de la impl: `connector-core`, no `apps/api` ni un package nuevo

Seguí la intuición del coordinador, con justificación propia (documentada también en el README):
`connector-core` ya es el hogar nombrado de la abstracción del conector (T5) y no dependía de nada
Hono-específico; agregarle `@ally/db` no rompe eso (`@ally/db` tampoco depende de un framework HTTP). Un
package nuevo (`@ally/secret-store`) partiría una sola interfaz con una sola implementación en dos
packages — exactamente lo que arch §5.3 llama "anti-sobre-abstracción". `apps/api` también hubiera
funcionado, pero el propio README de T5 ya decía explícitamente "Not here: ... the SecretStore
implementation" — dejarlo en connector-core hace que esa afirmación se mantenga consistente y la impl
queda al lado de la interfaz que implementa.

### Firma final de `put` — y el cambio a la interfaz de T5

```ts
export interface SecretStore {
  put(userConnectorId: string, credentials: ConnectorCredentials, ref?: string): Promise<string>;
  get(ref: string): Promise<ConnectorCredentials>;
  delete(ref: string): Promise<void>;
}
```

**Qué cambió respecto a T5:** la firma original era `put(credentials, ref?)`. Le agregué
`userConnectorId` como **primer parámetro obligatorio**.

**Por qué (no es un hack, es una corrección de una omisión real):** `connector_secret.user_connector_id`
es una FK `NOT NULL` (T4) — una fila de secreto nueva no puede insertarse sin saber a qué conexión
pertenece, así que `put` necesita ese dato en el camino de creación (`ref` ausente). Lo agregué también al
camino de actualización (no solo al de creación) por dos razones: (1) una sola firma consistente para
ambos casos, y (2) la impl puede verificar defensivamente que el `ref` recibido realmente pertenece a la
`userConnectorId` reclamada antes de mutarlo (ver el `and(eq(id, ...), eq(userConnectorId, ...))` en
`AesGcmSecretStore.put` — un chequeo barato contra mezclas cross-tenant, en vez de asumir la invariante
sin verificarla). Esto también es una desviación mínima y justificada respecto al pseudocódigo del arch
doc (`put(ref, creds)`, que — igual que la firma original de T5 — nunca contempló la FK). `get`/`delete`
quedaron intactos.

### Decisiones de diseño

1. **Encoding de `CONNECTOR_SECRET_KEY`: hex, 64 caracteres exactos.** Elegido porque
   `openssl rand -hex 32` lo produce directamente (sin problemas de padding/URL-safety de base64).
   Validado con Zod (`regex` + longitud exacta) — falla claro al boot, no en el primer cifrado.
2. **IV de 12 bytes aleatorios por operación** (`crypto.randomBytes(12)`) — el largo recomendado por
   NIST SP 800-38D para GCM. Nunca reusado (uno nuevo por cada `put`, incluso en el camino de update).
3. **Plaintext = `JSON.stringify(credentials)` completo**, no campo por campo — más simple, y
   `ConnectorCredentials` ya es un objeto chico sin campos que ameriten cifrado diferenciado.
4. **`ciphertext`/`iv`/`authTag` en base64** en las columnas `text` — encoding estándar para datos
   binarios en columnas de texto, evita duplicar el tamaño que tendría hex para el ciphertext (que puede
   ser más largo que iv/authTag).
5. **`key_id` es una constante (`"dev-env-key"`), no un env var nuevo.** El alcance de T6 solo pedía UN
   env var (`CONNECTOR_SECRET_KEY`); no agregué un segundo env var especulativo para algo que hoy no
   rota. `key_id` igual se persiste por fila (tal como pide el acceptance criteria) para que la futura
   rotación tenga de dónde partir sin migración de esquema.
6. **`scheme_version` hardcodeado a `1`** en código (no en env) — es una propiedad del esquema de
   cifrado que implementa el código, no una config de despliegue. `get` rechaza cualquier
   `scheme_version` que no sea `1` con un error claro, en vez de intentar decodificar a ciegas — esto es
   lo que deja la puerta abierta a un futuro `scheme_version=2` (KMS) sin romper filas viejas.
7. **Sin `try/catch` alrededor de la desencriptación GCM.** El error nativo de `node:crypto` cuando el
   auth tag no valida (`Unsupported state or unable to authenticate data`) ya no contiene ni plaintext ni
   key material — envolverlo en un `catch` solo para re-lanzar un mensaje "propio" arriesgaría
   accidentalmente interpolar algo sensible en el mensaje nuevo. Dejarlo propagar tal cual es la opción
   más segura. Verificado con un test dedicado (ver abajo).
8. **`get` valida `scheme_version` antes de intentar desencriptar** — si en el futuro conviven filas
   `scheme_version=1` (AES-GCM env) y `=2` (KMS), esto evita que `get` intente aplicar el esquema
   equivocado silenciosamente.

### Test-first (rojo real, confirmado dos veces)

- **`env.test.ts`**: escrito antes que `env.ts`; moví `env.ts` a un archivo temporal, confirmé
  `Cannot find module './env'`, restauré, confirmé verde. Además encontré y corregí dos bugs reales en
  mis propios fixtures durante el proceso (documentado para que quede el rastro): un key hex de prueba
  mal contado (62 en vez de 64 caracteres, lo cual hacía que el test "too long" en realidad probara un
  valor ahora válido) — lo arreglé generando el fixture con `"ab".repeat(32)` en vez de tipear un literal
  a mano, precisamente para que la longitud sea correcta por construcción; y un test que esperaba el
  mensaje de `openssl rand -hex 32` también para el caso "env var ausente", cuando en Zod el chequeo base
  de tipo (`string` faltante) se dispara **antes** que el `.regex()` que lleva el mensaje custom — igual
  que el precedente ya establecido en `packages/auth/src/env.ts` (sus propios tests solo verifican que el
  nombre del campo aparece en el caso "falta", no el mensaje custom). Ajusté el test para verificar el
  mensaje `openssl` solo en el caso de formato inválido (que sí llega al `.regex()`), no en el de campo
  ausente.
- **`secret-store.test.ts`**: escrito antes que `secret-store.ts`; confirmé rojo real
  (`Cannot find module './secret-store'`) corriendo `bun test src/secret-store.test.ts` contra el archivo
  inexistente, luego implementé. Durante la primera corrida en verde encontré un bug de **diseño del
  test** (no de la impl): varios `it()` reusaban el mismo `userConnectorId` para llamar `put` sin `ref`
  (camino de creación) en más de un test — cada `INSERT` sin `ref` intenta crear una fila nueva, y la
  segunda/tercera vez chocaba contra `UNIQUE(user_connector_id)` de T4 **correctamente** (no era un bug de
  `AesGcmSecretStore`, era la constraint haciendo su trabajo). Arreglé el fixture: un helper
  `createUserConnector(workspaceId)` que crea una fila `user_connector` fresca por cada test que necesita
  un `put` de creación independiente, dejando solo el test de "update in-place" reusando intencionalmente
  la misma conexión (que es justamente el escenario que ese test quiere probar).

### Resultado de `bun test` — casos cubiertos

```
cd packages/connector-core
bun run typecheck   → limpio
bun test             → 27 pass / 0 fail / 41 expect() calls (3 archivos: types.test.ts, env.test.ts,
                       secret-store.test.ts)
```

`secret-store.test.ts` (7 casos, contra la Postgres local real — requiere `docker compose up -d` +
migraciones T2/T3/T4 + seed de T2):
1. `put → get` devuelve credenciales idénticas (roundtrip completo, incluye `refreshToken`/`workspaceId`/
   `workspaceName`/`raw`).
2. `credentials_ref` tiene la forma documentada `secret://connector/{uuid}`.
3. **El `ciphertext`/`iv`/`authTag` almacenados NUNCA contienen el token en claro** — leí la fila real de
   `connector_secret` vía `db.query.connectorSecret.findFirst` y hice `expect(...).not.toContain(accessToken)`
   sobre las tres columnas (no un grep textual sobre un dump, pero equivalente: aserción directa contra el
   valor persistido).
4. `put` con un `ref` existente actualiza la fila in-place: mismo `ref` devuelto, **exactamente 1 fila**
   en `connector_secret` para esa `userConnectorId` tras dos `put`s, y el `get` posterior refleja las
   credenciales rotadas (no las originales) — prueba el camino de refresh de token sin violar
   `UNIQUE(user_connector_id)`.
5. `delete` borra la fila — `get` posterior del mismo ref rechaza.
6. `get` de un ref que nunca existió falla con un mensaje claro (`/no secret found/i`), sin acceso a
   ninguna fila real.
7. **El token nunca aparece en un mensaje de error**: corrompí a mano el `authTag` de una fila real
   (vía `db.update`, bypaseando la impl) para forzar un fallo de autenticación GCM en el siguiente `get`,
   y confirmé que el `.message` del error resultante no contiene ni el `accessToken` ni el `refreshToken`
   originales.

`env.test.ts` (7 casos, sin DB): happy path (hex válido, mayúsculas), y fail-fast (ausente, corto, largo,
no-hex, mensaje con `openssl rand -hex 32` en el caso de formato inválido).

Verificado además que no rompió nada existente: `packages/contracts` (29 pass), `packages/db` (1 pass) y
`packages/auth` (`typecheck` limpio) siguen en verde.

### Limpieza de datos de prueba

`afterAll` borra el `user` sembrado (`t6-seed-*`); el `ON DELETE CASCADE` de T3 (`user_connector.user_id`)
y T4 (`subject.user_connector_id`, `connector_secret.user_connector_id`) se encarga del resto. Verificado
por conteo directo en `psql` tras correr la suite: `0` filas en `user`/`user_connector`/`connector_secret`
con datos de prueba, `connector` sigue en `1` fila (el seed de T2, intacto).

### Fuera de alcance (respetado, no tocado)

- Impl real de KMS — documentada en el README (sección "Production seam"), no implementada.
- Endpoints OAuth (`GET /connectors/notion/connect`/`callback`) — T7.
- Descubrimiento (`listTopLevel`, `discoverSubjects`) — T8.
- `apps/web` — no tocado.

### Commit

**No se commiteó nada.** `git log` sin cambios (`8b0d1cb` sigue siendo HEAD). Nuevo en el working tree:
`packages/connector-core/src/env.ts`, `env.test.ts`, `secret-store.ts`, `secret-store.test.ts`,
`.env.example`; modificado: `packages/connector-core/src/types.ts`, `types.test.ts`, `index.ts`,
`package.json`, `README.md`.

### Follow-ups para T7/T8

- **T7** (OAuth callback de Notion) debe llamar `createDevSecretStore().put(userConnectorId, credentials)`
  **después** de tener el `user_connector` ya insertado/upserteado (para tener el `userConnectorId` a
  mano) — no antes. El `credentials_ref` devuelto es lo que se escribe en
  `user_connector.credentials_ref`.
- **T7/T8** (camino de refresh, cuando `Connector.refresh` devuelva credenciales nuevas para una conexión
  existente): llamar `put(userConnectorId, nuevasCredenciales, refExistente)` — el `ref` existente viene de
  `user_connector.credentials_ref` ya guardado; esto reutiliza la fila `connector_secret` en vez de crear
  una segunda (que violaría `UNIQUE(user_connector_id)` de T4).
- El env `.env.example` de `apps/api` (cuando exista, T7) va a necesitar heredar/repetir
  `CONNECTOR_SECRET_KEY` si `apps/api` lee `process.env` directamente en vez de siempre pasar por
  `createDevSecretStore()` sin overrides — a confirmar en T7.

---

## T7 — Notion OAuth: authorize URL + `exchangeCode` + endpoints connect/callback

**Estado:** implementado, test-first, `bun test` (42 pass / 0 fail en todo `apps/api`, incluyendo lo
preexistente) y `tsc --noEmit` en verde. **NO commiteado.** Primera tarea que toca `apps/api`.

**Nota de continuidad:** esta tarea se retomó tras un corte de sesión por error de API (no relacionado al
código). Al retomar, `client.ts`/`state.ts`/`env.ts` + sus tests ya estaban escritos y en verde (confirmado
antes de seguir); lo que faltaba —los endpoints Hono, el montaje en `app.ts`, y sus tests— es lo que se
completó en esta continuación.

### Qué se hizo

- **Nuevo** `apps/api/src/connectors/notion/env.ts` + `env.test.ts` — env fail-fast (Zod):
  `NOTION_CONNECTOR_CLIENT_ID`, `NOTION_CONNECTOR_CLIENT_SECRET`, `NOTION_CONNECTOR_REDIRECT_URI`, y
  `BETTER_AUTH_SECRET` (reusado, no un secreto nuevo — ver decisión de `state` abajo).
- **Nuevo** `apps/api/src/connectors/notion/state.ts` + `state.test.ts` — firma/verificación HMAC-SHA256
  del parámetro `state`, con tag de propósito para domain-separation del uso que better-auth hace de la
  misma clave.
- **Nuevo** `apps/api/src/connectors/notion/client.ts` + `client.test.ts` — `createNotionConnector(...)`:
  impl parcial de `Connector` (T5) para Notion.
- **Nuevo** `apps/api/src/connectors/notion/routes.ts` + `routes.test.ts` — los endpoints Hono
  (`GET /connect`, `GET /callback`) bajo `requireAuth`. **Esto es lo que se agregó en esta continuación.**
- **Editado** `apps/api/src/app.ts` — monta `notionConnectorRoutes` en `/api/connectors/notion`.
- **Editado** `apps/api/package.json` — deps nuevas: `@ally/connector-core`, `drizzle-orm`, `zod`
  (`drizzle-orm` se agregó recién en esta continuación, para el `eq(...)` que usan las actualizaciones de
  `user_connector` dentro de la transacción).
- **Editado** `apps/api/.env` / `.env.example` — vars nuevas: `NOTION_CONNECTOR_CLIENT_ID/SECRET/REDIRECT_URI`,
  `CONNECTOR_SECRET_KEY` (necesaria porque `routes.ts` ahora crea un `SecretStore` real vía
  `@ally/connector-core`, y esa validación de env corre apenas se importa `app.ts`, afectando a TODOS los
  tests de `apps/api`, no solo a los de Notion).
- **Editado** `packages/connector-core/src/secret-store.ts` — amendment de tipos menor (ver más abajo,
  "Ajuste de tipos en connector-core") para poder pasar una transacción (`tx`) a `createDevSecretStore`.
- **Editado** `packages/connector-core/README.md` — documenta ese ajuste de tipos.

Ningún otro archivo tocado. Sin descubrimiento de materias (`listTopLevel`/`discoverSubjects`, T8), sin
endpoints de lectura/desconexión (T9), sin `apps/web`.

### Dónde vive la impl de Notion, y por qué

`apps/api/src/connectors/notion/` — **no** en `packages/connector-core`. Sigue al pie la convención ya
explícita en el CLAUDE.md raíz ("Organize `src/` by domain — e.g. `connectors/` (e.g. `notion/`)...") y la
propia task doc T7 ("Lane: backend (`apps/api` + impl Notion)"). `connector-core` sigue siendo solo la
abstracción reusable (interfaces T5 + `SecretStore` dev T6); la impl concreta de Notion —que sí necesita
saber de HTTP/fetch, URLs de Notion, y (en `routes.ts`) de Hono/`requireAuth`— vive en el dominio de
`apps/api` donde se monta, igual que `me.ts`/`health.ts`.

### Endpoints y cómo se montaron

```
GET  /api/connectors/notion/connect    (bajo requireAuth) → 302 a la authorize URL de Notion
GET  /api/connectors/notion/callback   (bajo requireAuth) → intercambia code, crea/actualiza user_connector + connector_secret
```

`apps/api/src/connectors/notion/routes.ts` exporta `notionConnectorRoutes`, un sub-app Hono con
`.use("*", requireAuth)` seguido de `.get("/connect", ...).get("/callback", ...)` (métodos encadenados,
mismo patrón que `me.ts`/`health.ts` — necesario para que la inferencia de tipos end-to-end no se rompa,
per el skill `hono-bun`). `app.ts` lo monta con
`.route("/api/connectors/notion", notionConnectorRoutes)`, en el mismo lugar donde se montan `/health` y
`/me`. `env.ts`/`client.ts` se evalúan a nivel de módulo dentro de `routes.ts` (mismo patrón fail-fast que
`@ally/auth`'s `auth.ts`): importar `app.ts` ya valida el env de Notion inmediatamente.

**No se creó un `index.ts` separado de wiring.** Alternativa que consideré y descarté: una capa de
"factory con dependencias inyectadas" (`createNotionConnectorRoutes({ connector, secretStoreFactory, db,
... })`) para que los tests pudieran inyectar fakes. La descarté porque **no hacía falta**: la estrategia de
test elegida (mockear `globalThis.fetch`, no el `Connector` ni el `SecretStore`) hace que el `routes.ts`
"de producción" tal cual (sin DI) ya sea perfectamente testeable — ver la sección de testing abajo. Menos
indirección, diff más chico, mismo patrón que `me.ts` (que tampoco tiene una capa de DI, solo importa `db`
directo).

### Orden transaccional elegido (user_connector ↔ connector_secret)

El problema: `connector_secret.user_connector_id` es FK `NOT NULL` (T4) → el secreto no puede crearse
antes de que exista su `user_connector`. Pero `user_connector.credentials_ref` también es `NOT NULL` (T3)
→ una fila `user_connector` nueva necesita *algún* valor de `credentials_ref` antes de que el secreto
exista y devuelva el ref real.

**Solución (dentro de un único `db.transaction(async (tx) => {...})`):**
1. `SELECT` de una fila `user_connector` **activa** existente para `(user_id, connector_id, workspace_id)`
   `WHERE disconnected_at IS NULL` (la clave del índice único parcial de T3).
2. **Si existe** (reconexión del mismo workspace sin haberlo desconectado antes — un caso real, no
   especulativo: doble-click en connect, o re-autorizar sin disconnect): `secretStore.put(existing.id,
   credentials, existing.credentialsRef)` — actualiza el secreto **in-place** (mismo `id`, mismo
   `credentials_ref`), tal como diseñó T6. Luego `UPDATE user_connector SET workspace_name=...,
   last_synced_at=now()`. Devuelve `existing.id`.
3. **Si no existe:** `INSERT INTO user_connector (..., credentials_ref='secret://connector/pending', ...)
   RETURNING id` (placeholder, nunca se lee/interpreta como un ref real en ningún otro lado) →
   `secretStore.put(newId, credentials)` (sin `ref`, crea la fila `connector_secret` nueva) → `UPDATE
   user_connector SET credentials_ref = <ref real>`. Devuelve `newId`.
4. El `SecretStore` usado dentro de la transacción se construye con `createDevSecretStore({ db: tx })`
   —no con el `db` del módulo— para que un fallo en `put` (o en cualquier paso) revierta **todo** junto: no
   queda ni una fila `user_connector` huérfana con el placeholder, ni una fila `connector_secret` sin
   `user_connector` que la referencie desde afuera de la transacción.

`exchangeCode` (la llamada de red a Notion) se hace **antes** de abrir la transacción — no tiene sentido
tener una transacción de Postgres abierta esperando una llamada HTTP externa.

### Ajuste de tipos en connector-core (no es un cambio de interfaz)

`AesGcmSecretStore`/`createDevSecretStore` tipaban su parámetro `db` como el `Database` completo de
`@ally/db` (que incluye `$client`, la conexión `SQL` cruda). El `tx` que entrega
`db.transaction(async (tx) => ...)` (drizzle-orm) es compatible con la query builder pero **no** tiene
`$client` → no tipaba al pasarlo. Arreglado angostando el tipo a `type QueryClient = Pick<Database,
"insert" | "update" | "delete" | "query">` (el subconjunto real que usa `secret-store.ts`), que sí satisfacen
tanto `Database` como una transacción. **No** cambia la interfaz pública `SecretStore` ni ningún call site
fuera de ese archivo — documentado en el README de `connector-core`.

### Seguridad — D3 y no-leak del token

- **D3 respetado:** ningún uso de `auth.api.getAccessToken` ni lectura/escritura de la tabla `account` de
  better-auth en todo el módulo `connectors/notion/`. El flujo es 100% independiente del login.
- **Token nunca en el body de respuesta:** el callback responde `{ status: "connected", userConnectorId }`
  — nunca ecoa `credentials`. Verificado con un test que hace `res.text()` crudo (no solo `.json()`
  parseado) y confirma que ni el `access_token` ni el `refresh_token` fake aparecen en ningún lado del
  string completo de la respuesta.
- **Token nunca en la DB en claro:** verificado leyendo la fila `connector_secret` real y confirmando que
  `ciphertext` no contiene el token (mismo patrón de T6).
- **Token nunca en un mensaje de error:** `client.ts`'s `exchangeCode` deliberadamente NO interpola el
  body de la respuesta de error de Notion en el `Error` que lanza (solo el status code) — un body de
  error, en principio, podría ecoar campos del request. Verificado en `client.test.ts`.

### `state`: de dónde sale el secreto de firma

**Reusa `BETTER_AUTH_SECRET`** (no se introduce un secreto nuevo). Justificación: (1) D3 es sobre no
reusar el **token OAuth de login** ni la tabla `account` para datos del conector — firmar un nonce
anti-CSRF propio del round-trip connect→callback es una preocupación completamente distinta, no toca
tokens ni la tabla `account` en absoluto; (2) `BETTER_AUTH_SECRET` ya es un secreto generado de forma
segura y provisto en todo entorno donde corre `apps/api` (es requerido por `@ally/auth` para poder
importar `auth.ts` en absoluto); introducir un segundo secreto solo para esto sería aprovisionar/rotar algo
nuevo sin necesidad real. Separación de dominio lograda con un **tag de propósito**
(`"connectors:notion:state:v1"`) mezclado en el mensaje firmado, no con una clave distinta — así esta
firma nunca puede confundirse con el uso que better-auth le da a la misma clave subyacente, aunque
compartan el material de clave.

`signState`/`verifyState` (`state.ts`): HMAC-SHA256, payload `{ userId, exp, nonce }` en base64url,
formato `<payload>.<firma>`, ambos base64url (URL-safe sin encoding adicional). `verifyState` lanza
`InvalidStateError` (clase dedicada, no un `Error` genérico) ante cualquier fallo — firma incorrecta,
payload malformado, o expirado (TTL 10 minutos) — para que `routes.ts` pueda distinguir "esto es un state
inválido → 400" de cualquier otro error inesperado (que sí debe propagarse como 500).

### Manejo de `error=access_denied`

Corta ANTES de validar `state`/`code` — no crea filas, no llama a Notion. Respuesta elegida:
**`200` con `{ status: "cancelled", error }`** (no un 4xx): que el alumno rechace el consentimiento no es
un error del servidor ni un error del cliente que llama al endpoint (better-auth/el propio flujo hizo su
trabajo correctamente), es un resultado de negocio válido. Es una respuesta **placeholder** — no hay
todavía una página de `apps/web` a la que redirigir; documentado como follow-up.

### Test-first (rojo real confirmado)

`routes.test.ts` se escribió antes que `routes.ts`; confirmado rojo real corriendo la suite contra el
archivo inexistente (**404** en todos los casos, porque la ruta no estaba montada) antes de implementar.

**Bug real encontrado y arreglado durante el primer verde de `routes.test.ts`:** los tests inicialmente
fallaban con **401 reales de Notion** (no de mi mock) en los casos que sí esperaban usar la respuesta
mockeada. Causa: `client.ts` capturaba `const fetchFn = params.fetchFn ?? fetch;` **una sola vez**, en el
momento en que `routes.ts` construye el `connector` a nivel de módulo (al importar `app.ts`, antes de que
cualquier test corra) — parchear `globalThis.fetch` **después** de ese momento no tenía efecto porque
`exchangeCode` ya tenía cerrada sobre una referencia vieja de `fetch`. Arreglado resolviendo
`params.fetchFn ?? globalThis.fetch` **dentro** de `exchangeCode`, en el momento de la llamada, no en la
construcción del connector — así el monkey-patch de `globalThis.fetch` en `routes.test.ts` sí llega a
afectar la llamada real. Documentado inline en `client.ts`.

También encontrado y arreglado: dos errores de `tsc --noEmit` no atrapados por `bun test` solo (que no
type-chequea) — el `typeof fetch` de Bun exige un método estático `preconnect` que un fake no tiene
(arreglado con un tipo `FetchLike` más angosto en `client.ts`, y un cast `as unknown as typeof fetch` en el
test que sí necesita asignar a `globalThis.fetch`), y el problema de `Database` vs `QueryClient` ya descrito
arriba.

### Estrategia de testing — qué se mockea y qué es real

Solo la llamada HTTP a Notion (`POST /v1/oauth/token`) se mockea, vía monkey-patch de `globalThis.fetch`
(`beforeEach`... en realidad `afterEach` restaura; cada test que necesita una respuesta específica llama
`mockNotionTokenResponse(body, status)` antes de golpear el endpoint). Todo lo demás es real: Postgres
real (mismo patrón que T3/T4/T6), sesión real (seed directo de `user` + `testUtils()` de better-auth para
firmar una cookie válida, exactamente como `me.test.ts`), `AesGcmSecretStore` real (T6) escribiendo
ciphertext real en `connector_secret` real.

### Lista de casos de test — `routes.test.ts` (10 tests) + `client.test.ts` (8) + `state.test.ts` (7) +
`env.test.ts` (6) = 31 nuevos (+ 11 preexistentes de `apps/api` = 42 total)

**`routes.test.ts`:**
1. `GET /connect` sin sesión → 401.
2. `GET /connect` con sesión → 302, `Location` apunta a `api.notion.com/v1/oauth/authorize`, con
   `owner=user`, `response_type=code`, y `state` presente.
3. `GET /callback` sin sesión → 401.
4. `error=access_denied` → 200 `{status:"cancelled",...}`, **cero filas** `user_connector` creadas.
5. Falta `state` → 400.
6. `state` malformado (no tiene la forma `payload.firma`) → 400.
7. `state` firmado con un secreto distinto → 400.
8. `state` firmado correctamente pero para **otro** `userId` (probado con un segundo usuario sembrado
   real, no solo un userId inventado) → 400, y confirma **cero filas** para ese otro usuario.
9. `code` válido → 200, crea `user_connector` + `connector_secret`; **el `res.text()` crudo no contiene
   ni el access token ni el refresh token fake**; `credentials_ref` tiene la forma
   `secret://connector/{uuid}`; el `connector_secret.ciphertext` tampoco contiene el token.
10. Re-autorizar el mismo workspace activo dos veces → **1 sola fila** `user_connector` (workspace_name
    actualizado al segundo valor) y **1 sola fila** `connector_secret` (no dos) — prueba el camino de
    update-in-place end-to-end.
11. Token exchange con status no-2xx → falla con status ≥400, **no** se crea ninguna fila nueva (conteo
    antes/después idéntico) — la excepción de `exchangeCode` nunca llega a la transacción.

**`client.test.ts`:** URL de authorize con los params correctos; `kind==="notion"`; `exchangeCode` manda
Basic auth + `Notion-Version: 2026-03-11` + el body documentado exacto; mapea una respuesta válida a
`ConnectorCredentials`; maneja `refresh_token` ausente; un status no-2xx lanza un error claro que **no**
contiene el `clientSecret`; `refresh` lanza (stub); `listTopLevel` lanza mencionando T8 (stub).

**`state.test.ts`:** roundtrip sign→verify; formato URL-safe; secreto incorrecto → `InvalidStateError`;
payload alterado (userId cambiado post-firma) → `InvalidStateError`; state malformado → `InvalidStateError`;
expirado (`ttlMs:-1`) → error con "expired"; dos states para el mismo userId no son idénticos (nonce).

**`env.test.ts`:** happy path + fail-fast por cada var faltante + URL inválida para el redirect.

### Resultado de `bun test`

```
cd apps/api
bun run typecheck   → limpio
bun test             → 42 pass / 0 fail / 101 expect() calls (8 archivos: los 4 preexistentes de T7/T8
                       del auth pipeline + env.test.ts, state.test.ts, client.test.ts, routes.test.ts)
```

Corrido dos veces seguidas para confirmar idempotencia — mismo resultado ambas veces. Verificado por
conteo directo en Postgres tras la suite: `0` filas `t7-%` en `user`, `0` en `user_connector`, `0` en
`connector_secret` (todo limpiado vía `testCtx.test.deleteUser` + `ON DELETE CASCADE`).

### Prerrequisito externo — NO bloqueó esta tarea

Registrar la integración pública de Notion del conector (para tener `NOTION_CONNECTOR_CLIENT_ID/SECRET`
reales) es responsabilidad del usuario y **no** se hizo acá — los tests mockean Notion por completo, así
que T7 está implementada y testeada sin eso. **La E2E real (round-trip real contra `api.notion.com`,
incluyendo el page-picker real) queda pendiente de ese registro** — hoy `apps/api/.env` tiene valores
dummy (`dummy-connector-client-id`/`dummy-connector-client-secret`) para `NOTION_CONNECTOR_CLIENT_ID/SECRET`.

### Sobre el directorio `docs/pipelines/2026-07-29-agentic-completion-flow/`

**No lo creé yo.** Confirmado revisando el archivo: `00-architecture.md` se abre con "Autor:
`software-architect`" y trata sobre "Flujo agéntico de completado de átomos: capa de orquestación" — un
pipeline completamente distinto (orquestación de completado de átomos, LangGraph JS vs alternativas), sin
relación con el conector de Notion. No toqué ni referencé ese directorio en ninguna tarea de este dev log.
Parece ser la salida de una corrida de `software-architect` en otra sesión/agente en paralelo sobre este
mismo repo.

### Fuera de alcance (respetado, no tocado)

- `listTopLevel`/`discoverSubjects` (descubrimiento de materias) — T8.
- Endpoints de lectura (`/subjects/candidates`, `GET /api/connectors`) y desconexión (`DELETE`) — T9.
- `apps/web` — no tocado.
- Impl real de `refresh` (rotación de token) — decisión de producto abierta (arch §9, pregunta 5).

### Commit

**No se commiteó nada.** `git log` sin cambios (`8b0d1cb` sigue siendo HEAD). Nuevo en el working tree:
todo `apps/api/src/connectors/`; modificado: `apps/api/app.ts`, `apps/api/package.json`,
`apps/api/.env`/`.env.example`, `packages/connector-core/src/secret-store.ts`,
`packages/connector-core/README.md`.

### Follow-ups para T8/T9

- **T8** (`listTopLevel`/`discoverSubjects`): reemplaza el stub de `client.ts`'s `listTopLevel` por la impl
  real (Search paginado, throttle 3rps, 429/`Retry-After`). El resto de `client.ts` (authorize/exchangeCode)
  no debería necesitar cambios.
- **T9** (lectura/desconexión): puede reusar `notionConnectorId`/el patrón de resolución de
  `connector` por `kind` ya establecido en `routes.ts`.
- La respuesta `{status:"connected", userConnectorId}` del callback es un placeholder — cuando exista una
  página de `apps/web` para completar el onboarding, esto probablemente se vuelve un `c.redirect(...)` a
  esa página en vez de JSON. No documentado como decisión final, solo como nota de que hoy no hay adónde
  redirigir.
- Un `app.onError` centralizado (hono-bun skill, punto 7-9) no existe todavía en `app.ts` — el 500 que
  produce hoy un fallo de `exchangeCode`/DB es el manejo default de Hono, no uno curado. Fuera de alcance
  de T7 pero anotado como mejora cross-cutting razonable para cuando se toque `app.ts` de nuevo.

---

## T8 — Descubrimiento de materias (`listTopLevel` real + `discoverSubjects` + `POST /sync`)

**Estado:** implementado, test-first, `bun test` completo de `apps/api` en verde (73 pass / 0 fail / 166
expect() calls, corrido dos veces para confirmar idempotencia) y `tsc --noEmit` en verde. **NO commiteado**
— instrucción explícita del coordinador (T1–T7 ya están commiteados por el usuario en
`feat/notion-connector`; los commits los maneja el usuario, no yo).

**Nota de contexto de versionado:** desde T7, el usuario commiteó T1–T7 en la rama `feat/notion-connector`
(6 commits). Verifiqué el estado real de la rama antes de empezar (`git log`, `git status`) en vez de asumir
continuidad de sesión.

### Qué se hizo

- **Editado** `apps/api/src/connectors/notion/client.ts` — reemplaza el stub de `listTopLevel` (T7) por la
  implementación real: paginación de `POST /v1/search`, expansión de databases (`data_source`) vía
  `POST /v1/data_sources/{id}/query`, throttle ~3rps, reintento acotado en 429 (`Retry-After`), hook de
  refresh en 401.
- **Editado** `apps/api/src/connectors/notion/client.test.ts` — 11 tests nuevos para `listTopLevel`,
  reemplazando el único test "stub" de T7 (ya no aplica, `listTopLevel` está implementado).
- **Nuevo** `apps/api/src/connectors/notion/discover.ts` + `discover.test.ts` — `discoverSubjects`, función
  **pura**, con sus tests (11 casos, sin DB).
- **Editado** `apps/api/src/connectors/notion/routes.ts` — nuevo endpoint
  `POST /:userConnectorId/sync` (bajo `requireAuth`, ya montado por T7 en `/api/connectors/notion`).
- **Editado** `apps/api/src/connectors/notion/routes.test.ts` — nuevo describe block
  `POST /:userConnectorId/sync (T8)` (13 tests), separado del describe de T7 (seed propio).

Ningún otro archivo tocado. Sin enumeración de contenido interno/bloques (slice de embeddings), sin
jobs/Redis, sin IA, sin `apps/web`, sin endpoints de lectura/desconexión (T9).

### `listTopLevel`: verificado contra Context7, no de memoria

Antes de escribir, confirmé vía Context7 (`developers.notion.com`) el estado **real** de la API bajo
`Notion-Version: 2026-03-11` (la ya fijada en T7) — y encontré una discrepancia real con la letra literal
de la task doc/arch doc, que databan de antes de la migración de la API de Notion del **2025-09-03**:

- **La task doc dice "filtro `object ∈ {page,database}`"**, pero en la versión de API ya fijada, `POST
  /v1/search` **ya no devuelve objetos `database` crudos** — devuelve objetos **`data_source`** (Notion
  introdujo "data sources" como la unidad direccionable dentro de una database, porque ahora una database
  puede tener múltiples data sources). Un `data_source` trae su propio `parent: {type:"database_id",...}`
  **y** un campo de conveniencia `database_parent` (el padre del padre — el padre de la *database*), que es
  exactamente lo que hace falta para detectar "esta database está compartida en la raíz del workspace" **sin
  una segunda llamada** para traer el objeto `database`.
- Decisión: implementar contra `data_source` (lo que la API realmente devuelve hoy), no contra `database`
  (el término de la task doc, que describe el mismo concepto de producto pero con vocabulario de una
  versión de API anterior). Documentado inline en `NotionDataSourceObject` y en el comment de
  `listTopLevel`. Mismo criterio que en T2/T3/T4/T5 (cuando la fuente más específica/verificada difiere de
  un resumen, gana la fuente verificada) — acá la fuente es la API real, no un doc.
- **No se filtra por `filter.value` en el `POST /v1/search`** — se pide sin filtro y se clasifica del lado
  del cliente (`object === "page" | "data_source"`). Razón: `filter.value` en esta versión de la API acepta
  un solo valor a la vez (`"page"` **o** `"data_source"`, no ambos), lo que forzaría dos streams de cursor
  independientes (una paginación por tipo) para lograr lo mismo que un único stream sin filtro seguido de
  una clasificación trivial en memoria — más simple, mismo resultado.
- **Paginación**: `start_cursor`/`page_size` en el request body, `has_more`/`next_cursor` en la respuesta —
  confirmado exactamente como lo esperaba la task doc (esta parte no cambió con la migración).
- **Extracción de título**: el nombre de la propiedad-título de una page varía por schema ("Title", "Name",
  "title", ...) — solo su `type: "title"` está garantizado. `extractPageTitle` busca la property con
  `type==="title"` y toma `.title[0]?.plain_text`. Para un `data_source`, el título vive directo en
  `data_source.title[0].plain_text` (no anidado en `properties`).

### Fase 1 (buffer) vs Fase 2 (streaming) — por qué las dos

`listTopLevel` es un `AsyncIterable<DiscoveredSubject>` (interfaz ya fijada en T5), pero internamente hace
dos cosas con estrategias distintas:
1. **Fase 1 (Search top-level): bufferea todo en memoria** antes de yield-ear nada. Necesario porque el
   heurístico de `possiblyNested` (arch §2.5, "1 top-level con muchos hijos-página") es una propiedad
   **global** — no se puede decidir mirando una sola página de resultados aislada, hace falta haber visto
   **todo** el conjunto top-level para saber si "hay exactamente 1 candidato top-level en total." El
   conjunto esperado acá es chico (lo que el alumno compartió, no todo el workspace), así que bufferear es
   aceptable.
2. **Fase 2 (expansión de filas de cada database top-level): yield progresivo**, página por página, a
   medida que llegan. Acá el volumen puede ser grande (cientos de filas), así que bufferear todo sería la
   decisión equivocada.

`discoverSubjects` (el consumidor puro) de todos modos recibe la lista **completa** materializada
(el endpoint hace `for await` completo antes de llamar a la función pura) — así que el streaming de la Fase
2 es una optimización de memoria/latencia de la Fase de descubrimiento, no algo que cambie el contrato de
`discoverSubjects` (que siempre opera sobre el conjunto ya completo, coherente con lo que necesita para
calcular soft-deletes).

### `nodeType` de una fila expandida: `"database"`, no `"page"` (decisión explícita)

Una fila de una database, como objeto crudo de Notion, **es** técnicamente un `"page"`. Aun así, tagueé
`DiscoveredSubject.nodeType = "database"` para las filas expandidas (no `"page"`). Razón: `subject.node_type`
existe para que una capa futura distinga proveniencia — "esta materia vino de una page compartida
directamente" vs "esta materia vino de una fila de una database compartida" (la arch doc llama a esto
"regla sub-1" explícitamente, la única razón real por la que `node_type` necesita los dos valores
`page`/`database` en absoluto, dado que el contenedor database/data_source en sí **nunca** se convierte en
un `DiscoveredSubject** propio — solo sus filas). Es una decisión de criterio ante una ambigüedad genuina
en los docs fuente (ninguno especifica explícitamente esto letra por letra); documentada inline en el
comment de la Fase 2 en `client.ts`.

### Throttle, 429, y el hook de 401/refresh

- **Throttle**: gate de intervalo mínimo (`minRequestIntervalMs`, default 334ms ≈ 3rps) antes de cada
  request real a Notion (tanto para páginas de Search como para páginas de filas de database).
  **Inyectable** (`minRequestIntervalMs`/`sleepFn`), igual que `fetchFn` — en producción usa valores reales
  (throttle real + `setTimeout` real); los tests pasan `minRequestIntervalMs: 0` (o un `sleepFn` que
  registra llamadas sin esperar de verdad) para no volver la suite lenta, mismo patrón de seam ya
  establecido para `fetchFn` en T7.
- **429**: reintento acotado (`maxRetries`, default 3) honrando `Retry-After` (Context7-verificado: entero
  en segundos), con un techo (`MAX_RETRY_AFTER_SECONDS=30`) para que un `Retry-After` mal configurado nunca
  cuelgue un sync indefinidamente ("backoff acotado", tal como pide la task doc). Agotados los reintentos,
  lanza un error claro mencionando "429"/rate limit.
- **401 + refresh**: si Notion devuelve 401, y las credenciales tienen `refreshToken`, se intenta
  `this.refresh(credentials)` (llamando al método sibling del mismo objeto connector) — pero `refresh`
  sigue siendo el stub de T7 (lanza "not implemented", la política de rotación es una decisión de producto
  abierta, arch §9 pregunta 5). El resultado práctico hoy: un 401 con `refreshToken` presente falla con un
  mensaje que menciona el intento de refresh (no un 401 crudo silencioso); un 401 sin `refreshToken` falla
  con un mensaje que menciona 401/unauthorized directamente, sin intentar nada. El *hook* ya está
  cableado — el día que `refresh` deje de ser un stub, esto empieza a funcionar sin tocar `listTopLevel`.
  No me bloqueé en esto, tal como autorizaba la task.

### `discoverSubjects`: firma y por qué es pura

```ts
export interface ExistingSubject {
  id: string;
  externalId: string;
  deletedAt: Date | null;
}

export interface SubjectUpsertPlanEntry {
  externalId: string;
  externalParentId: string | null;
  nodeType: NodeType;
  name: string; // fallback "Untitled" ya aplicado
}

export interface SyncPlan {
  upserts: SubjectUpsertPlanEntry[];
  deleteIds: string[];
  warnings: string[];
}

export function discoverSubjects(params: {
  discovered: DiscoveredSubject[];
  existing: ExistingSubject[];
}): SyncPlan
```

**Por qué es pura:** cero I/O (nada de `fetch`, nada de `db.*`) — recibe **datos ya materializados**
(`discovered`, la lista completa que produjo `listTopLevel`; `existing`, filas `subject` ya leídas de la
DB por el caller) y devuelve **una decisión** (`SyncPlan`), sin ejecutarla. Esto es exactamente lo que la
task pide para reutilización futura por un worker (arch §5.7: la lógica de descubrimiento se escribe como
función pura "para que un worker la reuse cuando llegue el trabajo async real"). Los efectos (insertar,
actualizar, soft-deletar) los aplica el endpoint (`routes.ts`), no esta función.

**Decisiones de diseño dentro de la función pura:**
- **`upserts` es un entry por CADA candidato descubierto, siempre** — sea nuevo, ya activo, o reviviendo
  uno soft-deleted. La función pura **no distingue** insert-vs-update; eso lo decide la capa de DB con un
  `ON CONFLICT (user_connector_id, external_id) DO UPDATE` real (aprovechando la constraint de T4). Mantiene
  la función enfocada en una sola cosa: "mapear candidatos descubiertos a cómo debería verse la fila."
- **`deleteIds` solo incluye subjects actualmente activos** (`deletedAt === null`) que no aparecieron en
  `discovered` — uno ya soft-deleted que sigue sin aparecer no se re-marca (no hay nada que cambiar).
- **El fallback `"Untitled"`** (follow-up dejado en T4) se aplica acá: `subject.name` es `NOT NULL` (T4)
  pero `DiscoveredSubject.title` puede ser `null` — `discoverSubjects` es la capa de persistencia-planning,
  el lugar correcto para resolver esa discrepancia entre el contrato de wire (T1, sigue nullable a
  propósito) y la columna de DB.
- **Los warnings de `possiblyNested`** se generan acá (leyendo el flag ya calculado por `listTopLevel`,
  que es el único lugar con visibilidad sobre el conjunto completo sin filtrar de Notion) — `discoverSubjects`
  en sí mismo **no podría** calcular ese heurístico ni queriendo, porque solo ve candidatos ya filtrados a
  top-level.
- **Verificado que es pura de verdad** con un test explícito: llamarla dos veces con el mismo input produce
  un resultado deep-equal.

### El endpoint `POST /:userConnectorId/sync`

Flujo: valida ownership → lee credenciales del `SecretStore` → `for await` completo de `listTopLevel` →
lee subjects existentes de DB → `discoverSubjects` (pura) → aplica el plan en una transacción → devuelve
`SyncResult` (contrato de T1, validado con `.parse()` antes de responder, mismo patrón que `me.ts` con
`SessionResponse`).

**Ownership: 404, no 403 (decisión explícita, ya justificada por la propia task doc).** Un id inexistente,
un id de otro usuario, y un id **ya desconectado** los tres devuelven el mismo 404 genérico
(`{error:"Not found"}`) — indistinguibles entre sí. Un 403 filtraría "sí, este id existe, pero no es tuyo" a
cualquier usuario autenticado que adivine/enumere ids ajenos — exactamente lo que una frontera de
tenant-isolation no debe filtrar. Incluí el caso "ya desconectado" en el mismo bucket porque "sync" no es
una operación definida sobre una conexión ya cerrada (T9 es dueño de la semántica de reconexión/desconexión,
no este endpoint) — decisión mía, no pedida explícitamente, documentada inline.

**Bug real encontrado y arreglado:** un `userConnectorId` mal formado (no-UUID) pasado directo a
`eq(uc.id, userConnectorId)` sobre una columna `uuid` hace que **Postgres tire un error crudo de cast de
tipo** (500), no "no encontrado" (404) — un side-channel que filtraría "esto ni siquiera tiene forma de
UUID" de forma distinta a "no existe"/"no es tuyo". Arreglado con una validación de formato (`UUID_PATTERN`)
**antes** de tocar la DB, devolviendo el mismo 404 genérico. Verificado con un test dedicado
(`"not-a-uuid"` → 404, no 500).

### `sync_cursor`: qué se guarda y por qué es limitado

Se guarda el **máximo `last_edited_time`** (string ISO) visto entre todos los candidatos descubiertos en
ese sync run — leído del `raw.last_edited_time` que `listTopLevel` adjunta a cada `DiscoveredSubject`. **No
se usa para nada todavía**: cada sync sigue siendo un re-descubrimiento completo (`POST /v1/search` sin
filtro de fecha). Es una marca de agua de solo-escritura, documentada así en el comment del endpoint —
sienta la base para una futura mejora incremental (ordenar el Search por `last_edited_time` descendente y
cortar temprano cuando `last_edited_time <= cursor`) sin requerir un cambio de schema cuando llegue. Si no
se descubrió nada en un run, `sync_cursor` se deja sin tocar (no se pisa con vacío). Esto sigue al pie la
limitación que arch §3.3 ya documentó ("Notion no tiene delta token real").

### Test-first (rojo real, dos veces)

- **`discover.test.ts`**: escrito antes que `discover.ts`; confirmado `Cannot find module './discover'`
  antes de implementar.
- **`client.test.ts`** (sección `listTopLevel`): reemplacé el test del stub de T7 por 11 tests nuevos;
  confirmado rojo real corriendo contra el stub existente (fallaban con el mensaje "not implemented yet —
  see T8" en vez de las aserciones reales) antes de implementar.
- **`routes.test.ts`** (describe `POST /:userConnectorId/sync`): escrito antes de agregar el endpoint;
  confirmado 404 en todos los casos (ruta inexistente) antes de implementar.

### Resultado de `bun test` — `apps/api` completo

```
cd apps/api
bun run typecheck   → limpio
bun test             → 73 pass / 0 fail / 166 expect() calls (9 archivos)
```

Corrido dos veces seguidas — mismo resultado ambas veces (idempotencia de los tests de DB confirmada).
Verificado por conteo directo en Postgres tras la suite: `0` filas `t7-%`/`t8-%` en `user`, `0` en
`user_connector`/`subject`/`connector_secret`, `connector` sigue en `1` fila (seed de T2, intacto).

**Lista de casos de test — `client.test.ts` (`listTopLevel`, 11 nuevos):**
1. Pagina Search en 2+ páginas y devuelve solo top-level (excluye child page anidada).
2. Expande filas de un `data_source` top-level (`nodeType=database`, `externalParentId=id del
   data_source`).
3. `possiblyNested=true` cuando hay exactamente 1 top-level con 2+ hijos-página.
4. `possiblyNested=false` cuando hay más de 1 candidato top-level (aunque uno tenga hijos).
5. Título vacío → `title: null` (el fallback "Untitled" se aplica después, en `discoverSubjects`).
6. Throttle: `sleepFn` se invoca con una espera > 0 entre requests sucesivas.
7. 429 con `Retry-After` → reintenta y completa (verifica que se esperó exactamente 2000ms).
8. 429 repetido agota los reintentos → error claro mencionando 429/rate limit.
9. Error no-2xx no-429 (500) → error claro mencionando el status.
10. 401 con `refreshToken` → intenta refresh (stub) → error menciona "refresh".
11. 401 sin `refreshToken` → error menciona 401/unauthorized, sin intentar refresh.

**`discover.test.ts` (11 tests, sin DB):** upsert por cada candidato; fallback "Untitled" con título nulo;
mantiene título real; preserva `nodeType`/`externalParentId`; no planea delete de un subject que sigue
apareciendo; planea soft-delete de uno activo que desapareció; no re-planea delete de uno ya
soft-deleted; revive un soft-deleted que reaparece (sigue siendo upsert, sin delete); warning por
`possiblyNested` sin bloquear el plan; sin warnings cuando nada está flageado; pureza (mismo input dos
veces → mismo output).

**`routes.test.ts` (describe `POST /:userConnectorId/sync`, 13 tests, contra Postgres real):**
1. Search de 2 páginas → 2 materias persistidas, `topLevelSeen`/`subjectsUpserted` correctos.
2. Database top-level → filas persistidas como `subject` (`nodeType=database`).
3. Re-sync idempotente: misma materia dos veces seguidas → sigue habiendo **1 sola fila**.
4. Materia ausente en el 2º sync → `deleted_at` seteado (confirmado `subjectsDeleted:1` en la respuesta
   y `deleted_at IS NOT NULL` en DB); materia que reaparece en el 3er sync → revive (`deleted_at` vuelve a
   `NULL`, no se duplica, `name` refleja el título nuevo).
5. Título vacío en Notion → `subject.name = "Untitled"` persistido.
6. `possiblyNested` → aparece exactamente 1 warning mencionando el título del top-level.
7. Sync de un `user_connector` de otro usuario → 404.
8. Sync de un id inexistente → 404.
9. Sync de un id mal formado (no-UUID) → 404 (no 500 crudo de Postgres).
10. Sync sin sesión → 401 (mismo comportamiento que cualquier otra ruta detrás de `requireAuth`).

**Nota:** no dupliqué un test de 429 a nivel de endpoint — ya está cubierto en profundidad y rápido en
`client.test.ts` (2 casos: honra `Retry-After`, agota reintentos). Un test de 429 a nivel `routes.test.ts`
solo repetiría la misma cobertura con latencia real de `Retry-After` agregada sin ganar nada; decisión
explícita para no inflar el tiempo de la suite sin beneficio.

### Fuera de alcance (respetado, no tocado)

- Enumerar contenido interno/bloques de una page (slice de embeddings) — nunca se llama a
  `GET /v1/blocks/{id}/children` en ningún lado.
- Jobs/Redis (D-C, arch §5.7) — sync sigue siendo sincrónico, tal como decidido.
- IA — nada.
- `apps/web` — no tocado.
- Endpoints de lectura (`/subjects/candidates`, `GET /api/connectors`) y desconexión (`DELETE`) — T9.

### Commit

**No se commiteó nada.** Working tree: modificado `apps/api/src/connectors/notion/client.ts`,
`client.test.ts`, `routes.ts`, `routes.test.ts`; nuevo `apps/api/src/connectors/notion/discover.ts`,
`discover.test.ts`. El usuario/coordinador maneja los commits en `feat/notion-connector`.

### Follow-ups para T9

- **T9** (`GET /subjects/candidates`, `GET /api/connectors`, `DELETE`) puede reusar el mismo patrón de
  ownership 404 (id inexistente/ajeno → mismo 404 genérico) y la misma validación `UUID_PATTERN` para
  cualquier path param de tipo `uuid`.
- El campo `sync_cursor` queda escrito pero sin consumidor — si T9 o un futuro slice quiere mostrar "última
  sincronización" en la UI, `user_connector.last_synced_at` (un timestamp real) es el campo correcto para
  eso, no `sync_cursor` (que es un watermark interno, no pensado para mostrarse).
- Si algún día se implementa `refresh` de verdad (arch §9 pregunta 5), el hook de 401 en `listTopLevel` ya
  está cableado — no debería hacer falta tocar `client.ts` de nuevo, solo reemplazar el cuerpo de
  `refresh`.

---

## T9 — Candidatos + resumen + desconexión (**corte del slice**)

**Estado:** implementado, test-first, `bun test` completo de `apps/api` en verde (99 pass / 0 fail / 216
expect() calls, corrido dos veces) y `tsc --noEmit` en verde en todos los packages tocados. **NO
commiteado** — el usuario/coordinador maneja los commits en `feat/notion-connector` (T8 ya está en
`fc4cfcc`).

### ⚠ Hallazgo importante antes de escribir código: el path de `sync` (T8) no matchea el arch doc

Antes de implementar, releí `routes.ts` de T7/T8 como me pidió el coordinador — y noté que el endpoint
`POST /:userConnectorId/sync` de T8 quedó montado en `apps/api/src/connectors/notion/routes.ts`, montado a
su vez en `app.ts` bajo `/api/connectors/notion`. Eso pone el endpoint real en
**`/api/connectors/notion/:userConnectorId/sync`**. Pero tanto el arch doc (§5.1, la tabla de endpoints)
como mi propio comment en el contrato `SyncResult` (T1, `packages/contracts/src/connector.ts`: *"Exact shape
returned by `POST /api/connectors/:userConnectorId/sync` (T8)"*) especifican el path **genérico**
`/api/connectors/:userConnectorId/sync` — **sin** `/notion/`. Solo `connect`/`callback` están pensados como
Notion-específicos en el arch doc; `sync`, `subjects/candidates`, el listado, y `DELETE` son
**connector-agnósticos** por diseño (tienen que aplicar a cualquier `kind` futuro, no solo Notion).

**Esto es un bug real de T8 relativo a la arquitectura aprobada**, no una cuestión de estilo: `GET
/api/connectors` en particular **no puede** vivir bajo `/notion/` sin romper su propio propósito (listar
conectores de **todos** los kinds, no solo Notion).

**Decisión que tomé:** implementar las 3 rutas de T9 en un sub-app **nuevo y separado**,
`apps/api/src/connectors/routes.ts`, montado en `/api/connectors` (el path genérico correcto), **sin tocar**
el archivo de T8 (`connectors/notion/routes.ts`) ni mover su endpoint `sync` — T8 ya está commiteado y
revisado; mover código commiteado/revisado como efecto colateral de una tarea distinta sería un cambio
estructural no pedido, fuera del alcance atómico de T9. Documenté la discrepancia acá, explícitamente, para
que el usuario/coordinador decida si vale la pena un patch de seguimiento que mueva `sync` al path genérico
(cambiaría el path real de un endpoint ya en producción/testeado — una decisión de ustedes, no mía a tomar
en silencio).

**Qué significa esto para quien consuma la API hoy:** `sync` está en `/api/connectors/notion/:id/sync`
(no genérico, como quedó); `subjects/candidates`, el listado, y `disconnect` (T9, esta tarea) están en el
path genérico correcto `/api/connectors/...`. Inconsistente entre sí hasta que se decida corregir T8.

### Qué se hizo

- **Nuevo** `apps/api/src/connectors/ownership.ts` + `ownership.test.ts` — `findOwnedUserConnector`
  (helper compartido de tenant-isolation) + `isValidUuid`.
- **Editado** `packages/connector-core/src/types.ts` — nuevo método opcional `Connector.revoke?`.
- **Editado** `packages/connector-core/src/types.test.ts` — fake actualizado + 1 test nuevo para `revoke`.
- **Editado** `apps/api/src/connectors/notion/client.ts` — implementación real de `revoke` (Notion sí
  expone `POST /v1/oauth/revoke`, verificado con Context7 — ver abajo).
- **Editado** `apps/api/src/connectors/notion/client.test.ts` — 2 tests nuevos para `revoke`.
- **Nuevo** `apps/api/src/connectors/routes.ts` + `routes.test.ts` — los 3 endpoints de T9, montados en
  `/api/connectors`.
- **Editado** `apps/api/src/app.ts` — monta `connectorsRoutes` en `/api/connectors` (además de
  `notionConnectorRoutes` en `/api/connectors/notion`, sin tocar ese mount existente).

Ningún otro archivo tocado. Sin selección/materialización de contenido (próximo slice), sin enumerar
sources/bloques, sin `apps/web`.

### Los 3 endpoints y su forma

```
GET    /api/connectors/:userConnectorId/subjects/candidates  → SubjectCandidatesResponse { candidates: [...] }
GET    /api/connectors                                        → ConnectorSummary[]  (array pelado)
DELETE /api/connectors/:userConnectorId                        → { status: "disconnected" }
```

Los 3 bajo `requireAuth`, mismo patrón exacto de `me.ts`/T7/T8 (`.use("*", requireAuth)` primero,
`c.get("userId")` como tenant).

1. **Candidatos:** `subject` rows con `user_connector_id = :id`, `imported = false`, `deleted_at IS NULL`.
   Mapeo directo: `id`→`id`, `externalId`→`externalId`, `name`→`title`, `nodeType`→`nodeType`.
   **`possiblyNested` omitido a propósito** — era un warning transitorio de T8 (nunca se persistió en
   `subject`), y el contrato lo marca `.optional()` exactamente para este caso; inventarlo (p.ej. `false`)
   sería mentir sobre un dato que no existe.
2. **Listado:** join `user_connector` ⋈ `connector` (por `connector_id`) filtrado por `user_id` — sin
   filtrar por `disconnected_at` (activas **y** desconectadas, como pide la task). Array pelado (no
   `{connectors: [...]}`), tal como ya había decidido en el dev log de T1 para este endpoint específico.
3. **Desconexión:** soft (`disconnected_at = now()`), revoke best-effort, borra `connector_secret` — ver
   decisiones abajo.

### Decisión: revoke de Notion — SÍ existe, implementado

Verificado con Context7 (`developers.notion.com/reference/revoke-token`): **`POST /v1/oauth/revoke`** existe
para integraciones public. Mismo esquema de auth que el exchange de token (T7): **Basic auth**
(`client_id:client_secret` en base64), header `Notion-Version`, body `{ "token": "<access_token>" }`.
Respuesta exitosa: `{ request_id }` (no se lee, no hace falta). Implementado como método real
`Connector.revoke` (nuevo, opcional, agregado a la interfaz de T5 — ver abajo) en `client.ts`, siguiendo el
mismo patrón que `exchangeCode`: lanza un error claro en status no-2xx, **nunca** interpola el body de la
respuesta ni el token en el mensaje de error.

**Best-effort real, no solo de palabra:** el endpoint `DELETE` envuelve TANTO la lectura de credenciales
(`secretStore.get`) COMO la llamada a `revoke` en un solo `try/catch` — un fallo en cualquiera de los dos
pasos se loguea (`console.warn`, solo el `.message` del error, nunca el token ni las credenciales) y el
flujo **sigue** hacia el soft-disconnect. Verificado con un test dedicado que mockea el revoke con status
500 y confirma que el `DELETE` igual devuelve 200 y setea `disconnected_at`.

### Amendment a la interfaz `Connector` de T5 (aditivo, no rompe nada)

```ts
export interface Connector {
  // ...sin cambios...
  revoke?(credentials: ConnectorCredentials): Promise<void>;
}
```

Mismo criterio que el amendment de `SecretStore.put` en T6: opcional (como `refresh?`), porque no todo
provider futuro (Drive) necesariamente expone revocación — pero **no es especulativo**: Notion sí la tiene,
confirmada con Context7, así que es una capacidad real para la única implementación de este slice, no un
método "por si acaso". Actualicé el fake de `types.test.ts` (agregado `revoke: async () => {}` + 1 test) —
sin tocar ningún otro método existente.

### Decisión: ¿se borra `connector_secret` al desconectar? SÍ

Seguí la intuición del coordinador: al hacer `DELETE`, además de `disconnected_at`, se borra la fila
`connector_secret` correspondiente vía `SecretStore.delete(ref)`. Razón: el secreto no cumple ningún
propósito una vez desconectada la conexión — reconectar el mismo workspace más adelante pasa de nuevo por el
callback de T7, que **crea un `connector_secret` nuevo** para la conexión "reconectada" (no hay ningún
camino que espere que la fila vieja siga viva). Mantener ciphertext sin uso alrededor es pura superficie de
riesgo sin beneficio. Se borra **siempre** (dentro de la misma transacción que el soft-disconnect),
independientemente de si el revoke remoto tuvo éxito o no — son preocupaciones independientes: el revoke es
sobre el estado en Notion, el borrado del secreto es higiene de nuestro propio at-rest storage.

**Transacción:** `UPDATE user_connector SET disconnected_at = now()` + `secretStore.delete(ref)` (con un
`SecretStore` construido contra `tx`, mismo patrón de T7/T8) en un único `db.transaction` — si el delete del
secreto fallara, el soft-disconnect también se revierte (no queda un estado a medias: desconectado pero con
el secreto todavía vivo, o viceversa).

### Ownership: mismo criterio 404 en los 3 endpoints, con un matiz nuevo

**`findOwnedUserConnector`** (nuevo helper compartido, `ownership.ts`) centraliza la resolución: recibe
`{userConnectorId, userId, requireActive}` y devuelve la fila o `null` — id inexistente, mal formado
(no-UUID, validado ANTES de tocar Postgres para evitar el error crudo de cast de tipo que ya había
encontrado en T8), o de otro usuario, todos colapsan a `null` → 404 idéntico en el endpoint.

**El matiz nuevo — `requireActive`:**
- **Candidatos** (`requireActive: false`): un usuario puede seguir viendo las materias que se
  descubrieron para una conexión **ya desconectada** — son datos de lectura (`subject` no se borra al
  desconectar), y "ver qué se había descubierto" no es una operación sobre la conexión viva.
- **Desconexión** (`requireActive: true`): desconectar una conexión **ya desconectada** también 404 —
  mismo criterio que T8 aplicó a `sync` ("no tiene sentido re-sincronizar algo ya desconectado" ⟹ acá
  "no tiene sentido re-desconectar algo ya desconectado"). Decisión mía, no pedida explícitamente en la
  task, documentada inline en `routes.ts`.

No refactoricé el `sync` de T8 (archivo distinto, ya commiteado) para usar este helper compartido — hubiera
sido tocar código ya revisado/commiteado sin que la task lo pidiera. `ownership.ts` es nuevo, usado solo por
los 2 endpoints de T9 que lo necesitan (candidatos y desconexión); el listado no necesita ownership
per-fila (filtra directo por `user_id`).

### Test-first (rojo real, confirmado en cada pieza)

- **`ownership.test.ts`**: escrito antes que `ownership.ts`; confirmado `Cannot find module './ownership'`.
- **`types.test.ts`** (fake `Connector` + test de `revoke`): agregar `revoke: async () => {}` al fake y un
  test que lo llama, ANTES de agregar `revoke?` a la interfaz — confirmado rojo real de `tsc --noEmit`
  (`TS2353: Object literal may only specify known properties... 'revoke' does not exist`).
- **`client.test.ts`** (2 tests de `revoke`): escritos antes de implementar el método; confirmado rojo real
  (`connector.revoke?.(...)` resolvía a `undefined`, las aserciones sobre la URL/headers fallaban).
- **`routes.test.ts`** (T9, 15 tests): escrito antes de crear `routes.ts`; confirmado rojo real (404 en
  todos los casos, ruta inexistente) antes de implementar.
- **Bug real encontrado durante el primer verde de `routes.test.ts`:** mi helper `authedRequest` hacía
  `{ ...init, headers: { ...(init?.headers ?? {}), ...headers } }` — pero `headers` (lo que devuelve
  `testCtx.test.login`) es una instancia real de `Headers`, no un objeto plano; spread-earla con `{...headers}`
  **descarta silenciosamente sus entradas** (no son propiedades enumerables propias). Todos los requests
  "autenticados" llegaban en realidad **sin cookie**, y como `requireAuth` corre antes que cualquier lógica
  de la ruta, todo devolvía 401 en vez de los status esperados (200/404) — un bug de fixture de test, no de
  la implementación. Arreglado pasando `headers` directo (sin spread) al `init` de `app.request`.

### Resultado de `bun test` — `apps/api` completo

```
cd apps/api
bun run typecheck   → limpio
bun test             → 99 pass / 0 fail / 216 expect() calls (11 archivos)
```

Corrido dos veces seguidas — mismo resultado. Verificado por conteo directo en Postgres: `0` filas de
prueba (`t7-%`/`t8-%`/`t9-%`/`ownership-%`) en `user`/`user_connector`/`subject`/`connector_secret` tras la
suite; `connector` sigue en `1` fila (seed de T2). `packages/connector-core` (28 pass), `packages/db` (1
pass), `packages/contracts` (29 pass), `packages/auth` (typecheck limpio) — todos siguen en verde.

### Lista de tests

**`ownership.test.ts`** (9): `isValidUuid` (acepta válido, rechaza no-UUID, rechaza vacío);
`findOwnedUserConnector` (fila activa propia → la devuelve; id inexistente → null; id mal formado → null
sin tocar Postgres; fila de otro usuario → null; fila desconectada con `requireActive:true` → null; fila
desconectada con `requireActive:false` → la devuelve).

**`types.test.ts`** (+1): `revoke` opcional, cuando está presente resuelve sin valor de retorno.

**`client.test.ts`** (+2): POST a `/v1/oauth/revoke` con Basic auth + `Notion-Version` + body
`{token}` correcto; status no-2xx → error claro que no menciona ni el `clientSecret` ni el token.

**`routes.test.ts`** (T9, 15): candidatos — 401 sin sesión; solo `imported=false`+`deleted_at IS NULL`;
sigue mostrando candidatos de una conexión desconectada; 404 ajeno/inexistente/mal-formado. Listado — 401
sin sesión; array pelado con activas **y** desconectadas, `kind` correcto, sin filtrado cruzado de otro
usuario. Desconexión — 401 sin sesión; 404 ajeno/inexistente; soft-disconnect real (`disconnected_at`
seteado, fila sigue existiendo, `connector_secret` borrado — verificado con una query directa); un revoke
que falla (500 mockeado) **no** bloquea el 200; una conexión desconectada aparece como tal en el listado
subsiguiente; 404 (no 500) para un id mal formado.

### Fuera de alcance (respetado, no tocado)

- Selección/materialización de contenido — próximo slice, ni empezado.
- Enumerar sources/bloques — no tocado.
- `apps/web` — no tocado.
- El path de `sync` de T8 — **NO** movido (ver el hallazgo arriba); dejado exactamente como está,
  solo documentado.

### Commit

**No se commiteó nada.** Working tree: modificado `packages/connector-core/src/types.ts`, `types.test.ts`,
`apps/api/src/connectors/notion/client.ts`, `client.test.ts`, `apps/api/src/app.ts`; nuevo
`apps/api/src/connectors/ownership.ts`, `ownership.test.ts`, `apps/api/src/connectors/routes.ts`,
`routes.test.ts`. El usuario/coordinador maneja los commits en `feat/notion-connector`.

### Con esto, el slice del conector de Notion queda cerrado (T1–T9)

Flujo completo implementado y testeado: contratos (T1) → migraciones de dominio (T2–T4) → interfaces +
`SecretStore` (T5–T6) → OAuth dedicado (T7) → descubrimiento síncrono (T8) → lectura/desconexión (T9).
Pendiente de decisión humana: el prerrequisito externo (registrar la integración public real de Notion,
para la E2E manual). El path de `sync` de T8 señalado arriba **ya se corrigió** — ver la entrada
siguiente.

---

## Refactor post-T9 — mover `sync` al router genérico (aprobado por el usuario)

**Estado:** implementado, test-first, `bun test` completo de `apps/api` en verde (103 pass / 0 fail / 220
expect() calls, corrido dos veces) y `tsc --noEmit` en verde en todos los packages tocados. **NO
commiteado** — T9 tampoco estaba commiteada; el usuario/coordinador commitea T9 + este refactor juntos.

El usuario aprobó corregir la discrepancia que dejé documentada en el dev log de T9: mover `sync` del
router de Notion (`/api/connectors/notion/:id/sync`) al router genérico (`/api/connectors/:id/sync`, el
path que arch §5.1 y el contrato `SyncResult` siempre especificaron).

### Qué se hizo

- **Nuevo** `apps/api/src/connectors/notion/index.ts` — módulo de wiring compartido: `parseEnv` +
  `createNotionConnector` corren **una sola vez** acá; antes se corrían dos veces (una en
  `notion/routes.ts`, otra en `connectors/routes.ts` — cada archivo validaba el mismo env y construía su
  propia instancia del connector).
- **Nuevo** `apps/api/src/connectors/registry.ts` + `registry.test.ts` — `resolveConnector(kind)`, la
  costura de dispatch por `kind`.
- **Editado** `apps/api/src/connectors/ownership.ts` + `ownership.test.ts` — `findOwnedUserConnector` ahora
  hace `INNER JOIN` con `connector` y devuelve también `kind` (necesario para que `sync`/`disconnect`
  puedan resolver la implementación correcta).
- **Editado** `apps/api/src/connectors/notion/routes.ts` + `routes.test.ts` — **sacado `sync` por
  completo**; el archivo queda con **solo** `connect`/`callback`. Importa `env`/`notionConnector` desde
  `./index` en vez de construirlos.
- **Editado** `apps/api/src/connectors/routes.ts` — agregado `POST /:userConnectorId/sync` (movido y
  adaptado), y el `DELETE` ahora resuelve el connector vía `resolveConnector(userConnector.kind)` en vez
  de una instancia local separada.
- **Editado** `apps/api/src/connectors/routes.test.ts` — agregados los 11 tests de `sync` (adaptados) +
  1 nuevo (`disconnected → 404`), reutilizando los helpers ya existentes del archivo (`createConnection`,
  `authedRequest`, `otherUsersConnectorId`).
- **Editado** `apps/api/src/app.ts` — comment actualizado (ya no hay discrepancia de path que señalar).

Ningún otro archivo tocado.

### Dispatch por `kind`: `resolveConnector`

```ts
export function resolveConnector(kind: ConnectorKind): Connector {
  switch (kind) {
    case "notion":
      return notionConnector;
    default:
      throw new Error(`[connectors] no Connector implementation registered for kind "${kind}"`);
  }
}
```

Registry mínimo — **un** caso real (`notion`), sin sobre-abstraer (nada de plugin system, nada de mapa
dinámico registrable en runtime). Acá es exactamente donde entra `gdrive` en Release 2.0: un `case`
nuevo, nada más cambia en `routes.ts`. Un `kind` sin implementación es un **estado imposible hoy** (la
tabla catálogo `connector` solo tiene la fila sembrada `notion`, T2) — no input del usuario, así que
**lanza** (se propaga como 500), no un 4xx. Verificado con un test dedicado
(`resolveConnector("gdrive")` → throw mencionando "gdrive").

### El módulo de wiring compartido: `connectors/notion/index.ts`

Antes de este refactor, `connectors/routes.ts` (el router genérico) necesitaba una instancia de
`Connector` de Notion solo para el revoke best-effort del `DELETE`, y en vez de importarla de
`notion/routes.ts` (acoplar el router genérico a un router específico) construía **su propia** instancia
llamando `parseEnv(process.env)` y `createNotionConnector(...)` de nuevo — env validado dos veces,
dos instancias stateless pero redundantes. Extraje esa construcción a `connectors/notion/index.ts`
(un módulo de wiring, no un router) que exporta `env` + `notionConnector`. Tanto `notion/routes.ts`
(OAuth) como `registry.ts` (que el router genérico usa) importan de acá — una sola validación de env, una
sola instancia. `registry.ts` es la única dependencia del router genérico hacia el mundo de Notion; ya no
hay un import cruzado directo `connectors/routes.ts → connectors/notion/*`.

### `findOwnedUserConnector` ahora devuelve `kind`

Se agregó un `INNER JOIN` con `connector` (usando `getTableColumns(schema.userConnector)` de
`drizzle-orm` para no enumerar a mano las ~10 columnas de `user_connector` al armar el `.select({...})`
del join). **Nota de verificación de librería:** la doc de Context7 que consulté para esto mostraba
`getColumns` como el nombre de la función — pero la versión instalada (`drizzle-orm@0.45.2`) exporta
`getTableColumns`, no `getColumns` (confirmado grepeando directamente `node_modules/drizzle-orm/*.d.ts`,
no solo confiando en la doc). Usé el nombre real de la versión pineada.

### `notion/routes.ts` — verificado que queda solo con OAuth

Después de sacar `sync`, el archivo también perdió las importaciones que solo `sync` usaba:
`inArray`, `DiscoveredSubject`, `SyncResult`, `discoverSubjects`, `parseEnv`, `createNotionConnector`, y
el `UUID_PATTERN` local (que además ya no hacía falta porque `sync` — el único endpoint que lo usaba en
este archivo — se fue). Verificado con `grep` que no queda ninguna referencia colgante al path viejo
(`/api/connectors/notion/.../sync`) fuera de comments explicando la migración, y que `createNotionConnector(`
solo se llama **una vez** en código de producción (`notion/index.ts`) — las demás apariciones son
`client.test.ts` construyendo instancias aisladas para testear `client.ts` en sí mismo, no wiring de
producción duplicado.

### Tests movidos — lista completa (sin perder ningún caso)

Los 11 tests originales de T8 (`notion/routes.test.ts`, describe `POST /:userConnectorId/sync (T8)`) se
movieron a `connectors/routes.test.ts` (describe `POST /:userConnectorId/sync`, dentro del describe
`Connector-agnostic endpoints (T9)`), con el path adaptado (`/api/connectors/notion/${id}/sync` →
`/api/connectors/${id}/sync`) y el seed de credenciales simplificado (antes: roundtrip completo por
`/callback` con `signState`/Notion mockeado; ahora: el helper `createConnection` ya existente en este
archivo, que siembra vía `createDevSecretStore` directo — más simple, ya que `sync` nunca llama
`exchangeCode`, así que no hay necesidad de pasar por el callback real solo para conseguir un
`connector_secret` genuinamente desencriptable):

1. Search de 2 páginas → 2 materias persistidas, `topLevelSeen`/`subjectsUpserted` correctos.
2. Database top-level → filas persistidas como `subject` (`nodeType=database`).
3. Re-sync idempotente: misma materia dos veces seguidas → sigue habiendo 1 sola fila.
4. Materia ausente en el 2º sync → `deleted_at` seteado; materia que reaparece en el 3er sync → revive.
5. Título vacío en Notion → `subject.name = "Untitled"`.
6. `possiblyNested` → exactamente 1 warning mencionando el título del top-level.
7. Sync de un `user_connector` de otro usuario → 404.
8. Sync de un id inexistente → 404.
9. Sync de un id mal formado → 404 (no 500).
10. Sync sin sesión → 401.

**Nuevo (no estaba en T8):** 11. Sync de una conexión **ya desconectada** → 404 — antes esta rama de
`requireActive` solo estaba cubierta indirectamente (el chequeo inline de T8 ya la manejaba, pero no
tenía un test dedicado); ahora que pasa por el helper compartido `findOwnedUserConnector`, agregué el
test explícito, barato y directo de escribir.

Total: **12 tests** en el describe `POST /:userConnectorId/sync` de `connectors/routes.test.ts` (11
migrados + 1 nuevo). `notion/routes.test.ts` quedó con los 11 tests originales de T7 (`connect`/`callback`),
sin ningún test de `sync`.

### Resultado de `bun test` — `apps/api` completo

```
cd apps/api
bun run typecheck   → limpio
bun test             → 103 pass / 0 fail / 220 expect() calls (12 archivos)
```

Corrido dos veces seguidas — mismo resultado. Verificado por conteo directo en Postgres: `0` filas de
prueba tras la suite en `user`/`user_connector`/`subject`/`connector_secret`; `connector` sigue en `1`
fila (seed de T2). `packages/connector-core` (28 pass), `packages/db`, `packages/contracts`,
`packages/auth` — `tsc --noEmit` limpio en los cuatro.

### Commit

**No se commiteó nada.** `git log` sin cambios (`fc4cfcc`, T8, sigue siendo HEAD — T9 tampoco estaba
commiteada). El usuario/coordinador commitea T9 + este refactor juntos.

### Con esto, el slice del conector de Notion queda cerrado — path unificado con arch §5.1

Todos los endpoints por-conexión (`sync`, `subjects/candidates`, `DELETE`) viven en el router genérico
`/api/connectors`; el router de Notion (`/api/connectors/notion`) quedó reducido a exactamente lo que es
genuinamente específico del provider: `connect` y `callback`. Sin discrepancias pendientes contra el arch
doc.
