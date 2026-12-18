# Lexicon

Aplicación web full-stack para estudio de vocabulario en inglés basado en **oraciones reales en contexto**, **repetición espaciada FSRS** y **audio neural offline**, construida con Next.js, TypeScript, Drizzle ORM y PostgreSQL.

## Qué incluye

- **Sesiones de repaso FSRS (`/review`):** programación adaptativa por oración/uso (`ts-fsrs` v5), modo *sesión variada*, deshacer atómico, atajos de teclado, audio MP3 pre-generado y diccionario interactivo al tocar cualquier palabra.
- **Biblioteca y curación (`/library`):** búsqueda, filtros por etiqueta/categoría/dominio, archivo/restauración de sentidos y vista rápida de progreso.
- **Estadísticas (`/stats`):** retención real vs. aprendizaje, racha actual/máxima, pronóstico de carga a 14 y 30 días, comparativa nuevas vs. repasos, calendario de actividad de 13 semanas y lista de tarjetas difíciles (*leeches*).
- **Inbox de captura rápida (`/inbox`):** libreta sincronizada que cruza cada palabra contra el catálogo existente para detectar duplicados o raíces.
- **Autenticación y modo demo (`/login`):** cookie firmada `HMAC-SHA256` + hash `scrypt` para el propietario, y acceso **Demo de solo lectura** (simula repasos FSRS en memoria sin modificar la base de datos).

## Stack

- **Frontend & Backend:** Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS
- **Base de datos y ORM:** Drizzle ORM sobre PostgreSQL (**Neon** en producción, **PGlite** embebido en local/tests)
- **Algoritmo SRS:** `ts-fsrs` v5 con escrituras y `undo` atómicos en CTEs SQL + control optimista de versión
- **Scripts auxiliares:** Python 3 (`scripts/validate_vocabulary.py`, `scripts/export_xml.py`, `scripts/generate_audio.py`)
- **Calidad:** Vitest, TypeScript (`tsc --noEmit`), ESLint y GitHub Actions CI

## Desarrollo local

```bash
git clone https://github.com/yesidexe/lexicon.git
cd lexicon
npm install
npm run auth:setup   # genera usuario, hash scrypt y secreto en .env.local
npm run dev
```

En local, si no defines `DATABASE_URL`, la aplicación levanta automáticamente PostgreSQL embebido (**PGlite**) en `.local-pg/` y sincroniza el catálogo desde `data/vocabulary.json`.

### Scripts principales

```bash
npm run dev          # Servidor local (http://localhost:3000)
npm run typecheck    # Verificación de tipos (tsc --noEmit)
npm run lint         # ESLint
npm test             # Pruebas unitarias y de integración (Vitest + PGlite)
npm run build        # Build de producción
npm run db:sync      # Sincroniza data/vocabulary.json hacia PostgreSQL
npm run xml:export   # Exporta data/lexicon-deck.xml desde el catálogo JSON
```

## Estructura

```text
src/
├── app/
│   ├── (app)/         # Vistas autenticadas: /review, /library, /stats, /inbox, /settings
│   ├── api/           # Endpoints REST (auth, demo, review, undo, skip, library, stats, inbox, settings, backup)
│   └── login/         # Acceso privado y entrada en modo demo
├── components/        # AppShell, RichText, WordLookupModal, ModalPortal
├── db/                # Esquema Drizzle, adaptador Neon/PGlite, CTEs atómicos y sincronizador
├── lib/               # FSRS, cola de repaso, matcher de inbox, auth Edge/Node y caché
└── middleware.ts      # Protección de rutas y APIs
data/                  # Catálogo maestro (vocabulary.json) y exportación XML
scripts/               # Utilidades TypeScript y Python (sync, backup, validación, audio, XML)
tests/                 # Suite Vitest sobre PGlite en memoria
```
