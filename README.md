# Lexicon

Aplicación web full-stack para estudio de vocabulario en inglés basado en **oraciones reales en contexto**, **repetición espaciada FSRS** y **audio neural offline**, construida con Next.js, TypeScript, Drizzle ORM y PostgreSQL.

## Qué incluye

- **Sesiones de repaso FSRS (`/review`):** programación adaptativa por oración/uso (`ts-fsrs` v5), modo *sesión variada*, modos activos **Lectura / Cloze / Oído**, **Modo Enfoque (Zen)**, audio MP3 pre-generado con precarga y **Shadowing**, modo opcional de **2 o 4 botones**, menú rápido `⋯` por tarjeta, deshacer atómico, atajos de teclado y diccionario interactivo al tocar cualquier palabra.
- **Biblioteca y curación (`/library`):** búsqueda sin tildes, filtros por etiqueta/categoría/dominio, acceso directo **«Estudiar este filtro»** hacia `/review`, archivo/restauración de sentidos, marca de candidatas a borrar y vista rápida de progreso.
- **Estadísticas (`/stats`):** retención real vs. meta FSRS configurada, racha actual/máxima, pronóstico de carga a 14 y 30 días, comparativa nuevas vs. repasos, **distribución de intervalos**, **retención por categoría (POS)**, calendario de actividad de 13 semanas y lista de tarjetas difíciles (*leeches*).
- **Inbox de captura rápida (`/inbox`):** libreta sincronizada que cruza cada palabra contra el catálogo existente para detectar duplicados o raíces.
- **Configuración y respaldos (`/settings`):** ajustes de sesión variada/estándar, pasos FSRS, sistema de 2 o 4 botones, captura experimental de frases, barra de cobertura de audios MP3, respaldo JSON y **exportador CSV compatible con FSRS Optimizer** (`/api/stats/export`).
- **Autenticación y modo demo (`/login`):** cookie firmada `HMAC-SHA256` + hash `scrypt` para el propietario, y acceso **Demo de solo lectura aislado** (simula repasos FSRS en memoria y datos sintéticos sin exponer historial, inbox ni ajustes reales).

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
npm run backup       # Exporta respaldo JSON completo en .local-backups/
npm run restore      # Restaura un respaldo JSON (dry-run por defecto; --yes para aplicar)
npm run xml:export   # Exporta data/lexicon-deck.xml desde el catálogo JSON
npm run audio:generate # Sintetiza audios MP3 faltantes y actualiza audio-manifest.json
```

## Estructura

```text
src/
├── app/
│   ├── (app)/         # Vistas autenticadas: /review, /library, /stats, /inbox, /settings
│   ├── api/           # 16 endpoints REST (auth, demo, review, undo, skip, library, stats, stats/export, inbox, dictionary, settings, backup, sync)
│   └── login/         # Acceso privado y entrada en modo demo aislado
├── components/        # AppShell, RichText, WordLookupModal, ModalPortal, ui/Skeleton
├── db/                # Esquema Drizzle, adaptador Neon/PGlite, CTEs atómicos, backup/restore y sync
├── lib/               # FSRS, cola, cloze, audio/shadowing, demo-data, matcher de inbox, auth Edge/Node, caché y foco accesible
└── middleware.ts      # Protección de rutas y APIs (con /icon.svg público)
data/                  # Catálogo maestro (vocabulary.json) y exportación XML
scripts/               # Utilidades TypeScript y Python (sync, backup, restore, validación, audio, XML)
tests/                 # Suite Vitest sobre PGlite en memoria (core + integración API + simulación Neon HTTP)
```
