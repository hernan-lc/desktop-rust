# Build-time placeholders

Vite replaces compile-time placeholders using `app/app-info.ts` and the values
in `vite.config.ts`. Examples include `__DARWIN__`, `__WIN32__`, `__LINUX__`,
`__DEV__`, OAuth metadata, release channel, update URL, and build SHA.

Use the placeholder rather than runtime platform branching when the choice is
fixed for the target bundle. This lets Vite remove dead branches during
minification and keeps platform-specific code out of unrelated bundles.

Placeholders are declared as globals in `app/src/lib/globals.d.ts` and use the
`__NAME__` convention. When adding one, update the replacement map, the global
declaration, and tests that inspect build output.
