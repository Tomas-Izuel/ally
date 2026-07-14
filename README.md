# ally

Monorepo gestionado con **pnpm workspaces**.

## Estructura

```
ally/
├── apps/
│   ├── landing/   # Astro   — sitio de marketing / landing
│   ├── web/       # TanStack — aplicación web
│   └── api/       # Bun + Hono — API backend
├── packages/      # código compartido entre apps (futuro)
├── pnpm-workspace.yaml
└── package.json
```

## Requisitos

- Node >= 24
- pnpm 11.9.0
- Bun 1.3.x (para la API)

## Scripts

| Script            | Descripción                          |
| ----------------- | ------------------------------------ |
| `pnpm dev`        | Levanta todas las apps en paralelo   |
| `pnpm dev:landing`| Solo la landing (Astro)              |
| `pnpm dev:web`    | Solo la web (TanStack)               |
| `pnpm dev:api`    | Solo la API (Bun + Hono)             |
| `pnpm build`      | Build de todas las apps              |
| `pnpm lint`       | Lint de todas las apps               |

> Las apps aún no están inicializadas. Próximo paso: scaffolding de cada una.
