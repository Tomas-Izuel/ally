# ally — Planning de arquitectura: AUTH (API-side)

> Estado: **propuesta, pendiente de aprobación** antes de implementar.
> Autor: software-architect. No contiene código de aplicación (solo sketches de interfaz/config).
> Fecha: 2026-07-13. **Rev 2** — el mecanismo pasó de email+password a **social OAuth (Google + Notion)**;
> `user.id` = `text` aprobado. Los cambios respecto a Rev 1 están marcados con **[Rev 2]**.
> Documento hermano: [`01-tasks.md`](./01-tasks.md). Contexto de dominio:
> [`../../architecture/00-planning.md`](../../architecture/00-planning.md) y
> [`01-data-model.md`](../../architecture/01-data-model.md) (ya enmendado: `user.id uuid → text`).

---

## 1. Problema y contexto

MVP arranca por **autenticación**, **solo del lado API** (`apps/api` + contratos). `apps/web` queda
**fuera** de este planning.

Decisiones del usuario, cerradas:

- **Tenancy: B2C privado por-alumno.** Sin orgs/equipos/RBAC. `user_id` es el **tenant raíz** de todo el
  modelo (D4/P8 del dominio: `user_id` desnormalizado hasta `chunk`, filtro obligatorio pre-búsqueda vectorial).
- **Mecanismo: [better-auth](https://better-auth.com).**
- **[Rev 2] Métodos de login: social OAuth — Google y Notion. NO email+password.** Los proveedores social
  verifican la identidad; no hay contraseñas ni verificación de email propias.
- **`user.id` = `text`** (default de better-auth). Aprobado; el data-model doc ya está enmendado.

Restricciones del repo (sin cambios): `apps/api` vacío (Bun + Hono v4, a scaffoldear); `@ally/db` es el
**schema-of-record** Drizzle sobre `Bun.sql`, **sin tablas**, con disciplina `generate → review .sql →
commit → migrate` y **`push` prohibido**; `@ally/contracts` (Zod v4) andamiado; **no hay `docker-compose`**;
Node ≥24.

### Entorno AWS (verificado)

`aws_whoami`: cuenta **`445363793757`**, región **`us-east-1`**, principal `noeticai-bootstrap`. **[Rev 2]
Auth API-side ya no toca AWS en absoluto** — al ser 100% social OAuth, **desaparece la necesidad de SES**
(no hay emails de verificación/reset). Lo único AWS que la auth tocará en prod: **RDS Postgres** (target ya
previsto). Nada bloquea el MVP local.

---

## 2. Challenge / pushback

1. **No re-envolver los endpoints de better-auth en Zod.** better-auth **es dueño de sus rutas**
   (`/api/auth/*`, incluidos los **callbacks OAuth**), valida su propio flujo y expone su cliente tipado.
   Duplicar eso en `@ally/contracts` crea dos fuentes de verdad. El rol de `@ally/contracts` en auth es el
   **shape de sesión/usuario de respuesta** y los contratos de **nuestras** rutas (`/me`) — ver §6.

2. **[Rev 2 — EL punto que hay que cerrar ahora: Notion es login Y futura capa de connectors.]** Si el
   usuario loguea con Notion, better-auth guarda su access token de Notion en `account`. **¿La ingesta del
   connector reutiliza ese token o corre su propio OAuth?** Lo resuelvo firme en **D3 (§4)** porque, si no,
   auth podría cerrarle puertas al connector o sobre-privilegiar el login. Es la decisión de mayor impacto
   de este planning.

3. **[Rev 2] `account` deja de ser accesoria y pasa a ser central.** Con social-only, la identidad, el
   linking de proveedores y **los tokens OAuth** viven en `account`. Hay que tratarla como tabla de primera
   clase: cifrado de tokens en reposo, política de account-linking y refresh explícitos (no defaults ciegos).

*(Ya resueltos, no re-litigo: `user.id text` — aprobado; email verification / SES — eliminado con el cambio
a social.)*

---

## 3. Investigación (better-auth, vía Context7 — docs actuales)

- **Integración Hono** (`docs/integrations/hono.mdx`): igual que Rev 1 — un handler
  `app.on(["POST","GET"], "/api/auth/*", (c) => auth.handler(c.req.raw))` (acá caen **también los callbacks
  OAuth** `/api/auth/callback/:provider`) + middleware que hace `auth.api.getSession({ headers })` y guarda
  `user`/`session` en el contexto Hono tipado. En **Bun** el entry sirve con `export default { fetch:
  app.fetch, port }` (skill `hono-bun`), **no** `@hono/node-server`.

- **Google: proveedor social nativo.** `socialProviders.google: { clientId, clientSecret }`. Scopes de
  login por defecto `openid email profile` (identidad, mínimo).

- **[Rev 2] Notion: proveedor social NATIVO.** better-auth trae `socialProviders.notion: { clientId,
  clientSecret }` (doc `authentication/notion.mdx`; anunciado en la release 1.3). **No hace falta un
  provider custom para el login.** Fallback documentado por si un scope/comportamiento puntual no está
  cubierto: el plugin **`genericOAuth`** (`better-auth/plugins`) permite configurar cualquier OAuth2/OIDC a
  mano (`authorizationUrl`/`tokenUrl`/`userInfoUrl`/`scopes`/`redirectURI`/`getUserInfo`). **Recomendación:
  usar el provider nativo de Notion; recurrir a `genericOAuth` solo si aparece un bloqueo real.**
  > Nota sobre Notion: su OAuth **no usa scopes granulares** al estilo Google; el token (bot token) queda
  > acotado a **las páginas/DBs que el usuario selecciona en la pantalla de consentimiento**. Es decir, "qué
  > puede tocar" se decide por selección de páginas, no por un string de scope. Esto es central para D3.

- **[Rev 2] Tokens OAuth en `account`** (`docs/concepts/oauth.mdx`, `reference/options.mdx`): la tabla
  `account` guarda `accessToken`, `refreshToken`, `accessTokenExpiresAt`, `providerId`, `accountId`. Acceso
  server-side: `auth.api.getAccessToken({ body: { providerId, userId }, headers })` — **refresca solo** si
  expiró. Opciones clave:
  - `account.encryptOAuthTokens: true` → cifra los tokens en reposo (lo activamos).
  - `account.updateAccountOnSignIn: true` → refresca el token guardado en cada login.
  - `account.accountLinking` → linkear Google + Notion al **mismo** `user` (por email; `trustedProviders`,
    `disableImplicitLinking`).
  - `auth.api.accountInfo(...)` → info del proveedor por `accountId`.

- **Tipos inferidos**: `auth.$Infer.Session` sigue siendo la fuente de tipos; el front usará
  `better-auth/client` (con `signIn.social({ provider })`) y podrá importar tipos type-only desde `@ally/auth`.

---

## 4. La tensión central resuelta — better-auth ↔ @ally/db

### D1 — Integración de migraciones (sin cambios respecto a Rev 1)

**better-auth `generate` es el autor del schema Drizzle; drizzle-kit del repo es la única autoridad de
migración.** `better-auth generate --adapter drizzle --config packages/auth/src/auth.ts --output
packages/db/src/schema/auth.ts` → se agrega al barrel → flujo del repo `db:generate` (drizzle-kit) → **`.sql`
reviewable** → review a ojo → commit → `db:migrate`. **`better-auth migrate` NO se usa** (es para Kysely);
**`push` prohibido**. Regenerar tras cambios de config de auth es un paso documentado.
*(Opciones B/C descartadas en Rev 1 por doble autoridad de migración / schema a mano frágil.)*

### D2 — La tabla `user` de better-auth ES la del dominio (aprobado)

`user.id text` = tenant. Todas las FKs `user_id` del dominio son `text` → `user.id`; el resto de PKs siguen
`uuid`. Data-model doc ya enmendado. Extensión de `user` con campos de dominio vía `user.additionalFields`
(→ regenerar → migrar); **ninguno necesario en el MVP**. Billing/`user_plan` es dominio, no auth.

### [Rev 2] D3 — Token de login Notion vs. token del connector Notion (decisión de mayor impacto)

**Contexto:** login con Notion deja un access token en `account`. La futura ingesta (D1 del dominio: **escribe
in-place** en Notion → necesita **write**) también necesita acceso a Notion. ¿Se comparten?

**Opciones:**

- **(a) Reutilizar el token de login para la ingesta.** Un solo consentimiento.
  - *Pros:* menos fricción de UX aparente; un solo flujo.
  - *Contras (graves):* el login pediría, de entrada, selección de páginas + **write** solo para
    autenticarse → sobre-privilegio y peor UX de consentimiento; **acopla el ciclo de vida sesión↔connector**
    (sign-out / re-login / unlink rompe la ingesta; revocar la ingesta rompe el login); el scope de login
    (identidad) y el de ingesta (páginas concretas read+write) **difieren por naturaleza**; mezcla
    responsabilidades auth vs. connector; el token de login vive donde better-auth manda, no donde el
    connector necesita gobernarlo (rotación, re-consentimiento por página, etc.).

- **(b) Grants separados: login identidad-only; el connector corre su propio OAuth.** *(RECOMENDADA)*
  - *Pros:* login mínimo (identidad); la ingesta pide **su** consentimiento con selección de páginas +
    write cuando el alumno conecta el connector; **lifecycles desacoplados** (sign-out no mata ingesta,
    desconectar connector no desloguea); separación limpia auth/connector; **encaja con el data-model
    existente**, que ya previó `user_connector.credentials_ref` (puntero a secreto propio del connector, NO
    el token de la sesión).
  - *Contras:* dos consentimientos de Notion (uno al loguear, otro al conectar). Aceptable — son momentos
    distintos del journey y con permisos distintos.

**Decisión: (b).** **Auth NO asume que es dueña del token del connector; el connector NO lee el token de la
sesión.** El login (Google y Notion) es **identidad-only**; cada connector (Notion, y por simetría Google
Drive) gestiona **su propio grant OAuth** con sus scopes de recurso y guarda su credencial vía
`user_connector.credentials_ref`. *(La simetría es total: Google login = `openid email profile`; Google Drive
connector = scopes de Drive. Mismo patrón que Notion.)*

**Cómo NO cerrar puertas ahora (sin implementar el connector):**
1. **`account.encryptOAuthTokens: true`** desde ya → si en el futuro decidimos un camino de lectura liviano
   reutilizando el token de login, el token está fresco y cifrado.
2. **`updateAccountOnSignIn: true`** → el token de login se mantiene actualizado.
3. Dejar `auth.api.getAccessToken({ providerId: "notion", userId })` como **accesor sancionado** server-side:
   un connector futuro *podría* bootstrappear desde ahí si algún día se decide compartir, sin re-arquitectura.
4. `user_connector.credentials_ref` se mantiene **provider-agnóstico** (apunta a una entrada de secret store):
   puede apuntar a un grant propio del connector **o** (futuro) a una referencia al `account` de better-auth.
   No se hornea la suposición en ningún lado.
5. **Nota abierta (no bloquea auth):** usar la **misma app OAuth de Notion** para login y connector, o apps
   separadas, es decisión del planning del connector. Auth no la prejuzga; solo exige que su token de login
   **no** sea el que la ingesta consume por defecto.

**Este planning NO implementa la capa de connectors** — solo deja D3 tomada para que la auth no la contradiga.

---

## 5. Topología de la solución (API-side)

```
apps/api  (Bun + Hono v4)                         packages/
  src/                                              auth/  (@ally/auth)      ← NUEVO
    index.ts        # Bun entry: export default       src/
                    #   { fetch: app.fetch, port }       auth.ts     # betterAuth({ socialProviders, account })
    app.ts          # arma el Hono, monta /api/auth/*    env.ts      # Zod fail-fast: secret/url + OAuth creds
    middleware/                                          index.ts    # export { auth } + tipos $Infer
      session.ts    # set user/session en contexto     (depende de @ally/db + @ally/contracts)
      require-auth.ts# guard → 401; expone tenant
    routes/                                          db/  (@ally/db)  ← schema-of-record (ya existe)
      health.ts                                        src/schema/auth.ts  ← better-auth generate escribe acá
      me.ts         # GET /me protegido                 migrations/   # .sql reviewable (drizzle-kit)
  (dep: @ally/auth, @ally/db, @ally/contracts)       contracts/  (@ally/contracts)  ← ya existe
                                                       src/auth.ts   # SessionUser/Response + AuthProvider
```

### Flujo de request (social OAuth)

1. **Inicio de login:** el front (después) llama al cliente → redirige a `GET /api/auth/sign-in/social`
   (provider `google` | `notion`) → better-auth redirige al consentimiento del proveedor.
2. **Callback:** el proveedor redirige a **`/api/auth/callback/:provider`** (dentro de `/api/auth/*`,
   manejado por `auth.handler`). better-auth valida el `state` (CSRF), intercambia el code por tokens, hace
   **upsert de `user`** (linkeando por email si ya existe — `accountLinking`), **guarda el `account`** con
   tokens (cifrados) y **emite la cookie de sesión `httpOnly`**.
3. **Middleware de sesión** (`app.use("*")`): `auth.api.getSession({ headers })` → `c.set(user/session)`
   (o `null`). Degrada a `null` si la lookup falla (no 500).
4. **`requireAuth`** (guard de rutas de dominio): `null` → `401`; si no, expone `userId = user.id` (**tenant**).
   Punto donde nace la tenancy que todo el modelo usa.
5. **`GET /me`** (protegida): devuelve el shape de sesión/usuario de `@ally/contracts` (incluye qué
   proveedores tiene linkeados el usuario).

### Dónde vive better-auth (sin cambios)

Package **`@ally/auth`** posee la instancia `betterAuth(...)`; las **definiciones Drizzle** de las tablas de
auth viven en `@ally/db` (schema-of-record). `@ally/auth → @ally/db`; `apps/api → @ally/auth, @ally/db,
@ally/contracts`. Sin ciclos. El front consumirá tipos type-only + `better-auth/client`.

### Bootstrap chicken-and-egg (sin cambios)

Primera generación con `drizzleAdapter(db, { provider: "pg" })` **sin** `schema` (el CLI infiere tablas de la
config); tras generar + migrar, se cablea `schema` de vuelta. Orden T3 → T4 → T5.

### [Rev 2] Secretos / env (fail-fast Zod en `@ally/auth/src/env.ts`)

| Var | Consumido por | Notas |
|-----|---------------|-------|
| `DATABASE_URL` | `@ally/db` (ya, fail-fast) | Postgres del compose en local. |
| `BETTER_AUTH_SECRET` | `@ally/auth` | Secreto de firma/cifrado. Nunca en el repo. `openssl rand -base64 32`. |
| `BETTER_AUTH_URL` | `@ally/auth` | `baseURL` = `http://localhost:3000` (API :3000, aprobado). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | `@ally/auth` | Credenciales OAuth de Google (login identidad-only). |
| `NOTION_CLIENT_ID` / `NOTION_CLIENT_SECRET` | `@ally/auth` | Credenciales OAuth de Notion (login identidad-only). |
| `TRUSTED_ORIGINS` | `@ally/auth` | Origen del front para CSRF/origin check: `http://localhost:5173` (aprobado). |

- **Callback/redirect URIs a registrar** en cada consola de proveedor:
  `http://localhost:3000/api/auth/callback/google` y `.../callback/notion` (y las de prod cuando exista deploy).
- Todas las OAuth creds validadas fail-fast: si falta una, `@ally/auth` tira error claro al importar.

### Infra local mínima (aprobada)

`docker-compose.yml` en la raíz: **Postgres** con pgvector (`pgvector/pgvector:pg16`) — requisito duro de la
auth — y **Redis** (`redis:7`) — no lo usa la auth MVP, se deja listo para el sistema. La auth arranca solo
con Postgres.

---

## 6. Contratos en `@ally/contracts` (`src/auth.ts`)

**Principio:** better-auth es dueño del flujo/validación de sus endpoints OAuth. **No** definimos Zod ni rutas
Hono que los re-envuelvan. Acá vive:

1. **[Rev 2] `AuthProvider` (enum Zod):** `"google" | "notion"`. Fuente única del set de proveedores.
2. **[Rev 2] `SessionUser` (Zod → tipo):** espeja `auth.$Infer.Session.user` (`id: string`, `email`, `name`,
   `emailVerified`, `image`, `createdAt`) **+ `linkedProviders: AuthProvider[]`** derivado de las filas de
   `account` del usuario (para que la UI sepa con qué logueó / qué puede linkear).
3. **`SessionResponse`:** `{ user: SessionUser; session: { expiresAt; ... } }` — exactamente lo que devuelve
   `GET /me`.
4. **[Rev 2] Sin constantes de contraseña** (no hay password). Si el front necesita mapear códigos de error
   OAuth de better-auth a mensajes, se agrega un `AuthErrorCode` enum después (diferible).

**Anti-deriva:** test type-level de que `auth.$Infer.Session.user` es asignable a `SessionUser` (rompe si
better-auth cambia el shape).

---

## 7. Preocupaciones transversales

- **[Rev 2] Seguridad OAuth:** validación de `state` (CSRF) y origin check **activados** (default de
  better-auth) con `trustedOrigins`. Cookies `httpOnly` + `secure` (prod). **`account.encryptOAuthTokens:
  true`** — tokens de proveedor cifrados en reposo (D3). Secretos fuera del repo.
- **[Rev 2] Account linking:** `accountLinking.enabled` con linkeo por email entre Google y Notion. Definir
  si Google y Notion se consideran `trustedProviders` (ambos verifican email → sí, salvo objeción). Evita
  usuarios duplicados cuando alguien usa los dos.
- **[Rev 2] Refresh de tokens:** `getAccessToken` refresca solo; `updateAccountOnSignIn: true`. (Nota: los
  tokens de Notion son de larga vida; los de Google usan refresh estándar — better-auth abstrae ambos.)
- **Observabilidad:** logging estructurado; eventos de auth (sign-in/out por proveedor, fallos de callback)
  con `userId`/`provider`, **nunca** tokens. Health en `/health`.
- **Fallos & rollback:** migraciones `.sql` reviewables/versionadas → rollback = migración inversa. Si
  `getSession` falla (DB caída), el middleware degrada a `null` (401, no 500).
- **Migración de datos:** ninguna (greenfield).
- **Rate limiting:** in-memory de better-auth para MVP; Redis (secondary storage) en prod — post-MVP.
- **Escala/costo:** sesión en Postgres; MVP local $0; prod incremental sobre RDS previsto; **sin SES**.

---

## 8. Preguntas abiertas / supuestos

1. **[Rev 2] Apps OAuth de Notion y Google a registrar** (client id/secret + redirect URIs de arriba). Es
   setup externo, prerequisito de probar el flujo real. ¿Las crea el usuario y nos pasa las credenciales?
2. **[Rev 2] Account linking Google↔Notion por email:** ¿tratamos ambos como `trustedProviders` (login con
   cualquiera de los dos cae en el mismo `user` si el email coincide)? Recomiendo **sí**. Confirmar.
3. **[Rev 2] App OAuth de Notion: ¿una sola para login y (futuro) connector, o separadas?** No bloquea auth
   (D3 desacopla los grants), pero conviene que el usuario lo tenga en mente al registrar la app.
4. **`baseURL`/puertos:** API `:3000`, front `:5173` — **aprobados**.
5. **Social login futuro extra** (GitHub, etc.): no planificado; sería otro `socialProviders.*`.

### Fuera de alcance (explícito)

- **Todo `apps/web`** (botones de login social, cliente better-auth, guards de ruta).
- **Email+password, verificación de email, reset, SES** — eliminados con el cambio a social.
- **La capa de connectors** (ingesta Notion/Drive, su OAuth propio). **D3 deja la decisión tomada**, pero no
  se implementa acá.
- **2FA, passkeys, magic link, orgs/RBAC** — post-MVP / contradicen la tenancy B2C.
- **Billing / `user_plan` / créditos** — dominio, planning aparte.
- **Rate-limit sobre Redis** — post-MVP.

---

**Plan listo para aprobación (Rev 2).** Recomendado: better-auth vía **D1** (CLI `generate` autor del schema
Drizzle, drizzle-kit dueño de migraciones reviewables), `user` unificado (`id text` = tenant, **D2**), login
**social Google + Notion nativos** (identidad-only), **D3**: login y connector con **grants OAuth
separados** (auth no es dueña del token del connector) dejando puertas abiertas vía `encryptOAuthTokens` +
`getAccessToken` + `credentials_ref` provider-agnóstico; config en `@ally/auth`, montaje + middleware +
`requireAuth` en `apps/api`, contratos de **sesión** (con `AuthProvider`/`linkedProviders`) en
`@ally/contracts`, infra `docker-compose` (Postgres requerido, Redis listo). Lane única: **backend/shared**.
Ver [`01-tasks.md`](./01-tasks.md).
