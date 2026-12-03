# Membership HTTP routes

The gateway requires an explicit alias or a service `rest` declaration. Its main route filters both kinds of aliases to exclude `$node.**` and any action whose last segment is `createMany`, `updateMany`, `removeMany`, `replace` or `removeAllEntities`. The public and unauthenticated auth routes have a fixed set of aliases. Moleculer `public` visibility keeps a named action callable by trusted broker services and prevents HTTP publishing.

## Alias changes and session endpoints

The local gateway registry had 187 aliases at `56ba6a3` and 190 after this change. The comparison used all `services/*.service.ts`, the locked dependency versions and the API's enabled `$node.metrics` action. It registered service schemas with external services offline. All paths below include the `/rusys` prefix at runtime.

| Method and path            | Action                  | Access and change                                                |
| -------------------------- | ----------------------- | ---------------------------------------------------------------- |
| `GET /auth/me`             | `auth.me`               | Authenticated, added                                             |
| `POST /auth/users/logout`  | `auth.users.logout`     | Authenticated, added                                             |
| `POST /auth/refreshToken`  | `auth.refreshToken`     | Unauthenticated, added                                           |
| `POST /auth/refresh`       | `auth.refreshToken`     | Unauthenticated, existing                                        |
| `POST /auth/login`         | `auth.login`            | Unauthenticated, existing                                        |
| `POST /auth/evartai/sign`  | `auth.evartai.sign`     | Unauthenticated, existing                                        |
| `POST /auth/evartai/login` | `auth.evartai.login`    | Unauthenticated, existing                                        |
| `GET /users/me`            | `auth.me`               | Authenticated, existing                                          |
| `POST /users/logout`       | `auth.users.logout`     | Authenticated, existing                                          |
| `PATCH /tenants/:id`       | `tenants.updateDetails` | Existing admin access and path, retargeted from `tenants.update` |

## Group and identity call sites

- `POST /tenants` calls `tenants.invite`, which builds the auth request from explicit invitation fields and uses the returned group. `PATCH /tenants/:id` forwards only the ID and `name`, `email`, `phone` and `code` to the database action. Raw tenant create, update and replace paths cannot change the auth-group binding over HTTP.
- `POST /users` calls `users.invite`. The auth company ID comes from the authenticated profile or the persisted tenant selected by a system administrator. Only contact and name fields are forwarded beside the auth-service identity. `POST /users/:id/impersonate` remains system-admin only and resolves the auth identity from the local user.
- `POST`, `PATCH` and `DELETE /tenants/:tenantId/users/:userId` target `tenantUsers.addUser`, `updateUser` and `removeUser`. They derive `groupId` and the auth user ID from stored records. `PATCH /users/:id` delegates role edits to the same `tenantUsers.updateUser` check, which requires a system administrator or an administrator profile for the target tenant. `DELETE /users/:id` and `DELETE /tenants/:id` retain their existing checks and internal group cleanup calls.
- `auth.afterUserLoggedIn` and `seed` call `auth.createUserWithTenantsIfNeeded`. It uses `users.findOrCreate` and `tenantUsers.createRelationshipsIfNeeded` with auth-service data. Tenant/user invitations also use the relationship helper. The helper uses `tenants.findOrCreate` and the internal `tenantUsers.create` or `update` actions. The gateway's token authentication supplies the identity used by `users.resolveByAuthUser`.
- The installed auth mixin forwards group, user, permission and app parameters to auth. The `/auth` route already restricted raw auth action names. Only the session aliases in the table are exposed. Internal calls also use `groups.get` for invitation and tenant population, `groups.remove` for tenant deletion, `users.remove` for user deletion, and `permissions.getUsersByAccess` for expert selection.
- The API-side membership call sites use broker calls for the actions above. The API's request-document preview calls `GET /jobs/requests/:id/html`, which is still declared on `jobs.requests.getRequestHtml`.

Broker visibility changed to `public` for `auth.createUserWithTenantsIfNeeded`, `tenants.create`, `tenants.update`, `tenants.findOrCreate`, `users.findOrCreate`, `users.resolveByAuthUser`, `tenantUsers.createRelationshipsIfNeeded` and the database mixin actions for `tenantUsers` (`count`, `create`, `createMany`, `find`, `get`, `list`, `remove`, `replace`, `resolve`, `update`).

## Removed action-name mappings

The list below enumerates the 419 published actions covered by the former main-route fallback, grouped by service name. Actions may retain a declared HTTP alias listed by the gateway. The list excludes the action names under `/auth` and `/public`, whose gateway prefixes already required aliases. To find the old action name, join the service and action with a dot.

- `$node` — `actions`, `events`, `health`, `list`, `metrics`, `options`, `services`
- `api` — `listAliases`, `ping`
- `conventions` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms` — `_getFeatureCollectionFromGeom`, `_getGeometryArea`, `backfillClassifierIds`, `checkAssignmentsForUser`, `checkFormData`, `checkGeom`, `count`, `create`, `createMany`, `find`, `findOne`, `get`, `getAssigneeForForm`, `getHistory`, `getPlaces`, `getTasks`, `getTasksCount`, `import`, `list`, `listAssignees`, `my`, `populateByProp`, `relevantFormsCount`, `remove`, `replace`, `resolve`, `setAssignee`, `setPlace`, `setSpecies`, `setTags`, `update`, `updateBatch`, `upload`, `uploadMedia`
- `forms.criteria` — `bySpecies`, `count`, `create`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.criteria.signs` — `count`, `create`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.criteria.signs.stages` — `count`, `create`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.criteria.taxonomies` — `count`, `create`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.histories` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.settings.eunis` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.settings.options` — `count`, `create`, `find`, `findOne`, `get`, `getTranslates`, `list`, `populateByProp`, `resolve`, `update`
- `forms.settings.sources` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `forms.types` — `validateActivity`, `validateEvolution`, `validateMethod`
- `jobs.requests` — `generateAndSaveGeojson`, `generateAndSavePdf`, `getRequestHtml`
- `maps` — `checkAuth`, `generateServerToken`, `generateToken`, `getDefaultLegendData`, `getInvaLegendData`, `getMapsData`, `getOwnData`, `getRequestGeom`, `getRequestItems`, `getSrisLegendData`, `getUserData`, `myGeom`, `qgisQuery`, `verifyToken`
- `maps.hexagons` — `_getFeatureCollectionFromGeom`, `_getGeometryArea`, `all`, `findOne`, `getSpecies`, `getStats`, `getStatsEndangered`, `getStatsInvasive`, `populateByProp`
- `minio` — `bucketExists`, `cleanTempFolder`, `copyObject`, `fGetObject`, `fPutObject`, `fileStat`, `getFile`, `getObject`, `getPartialObject`, `getUrl`, `listBuckets`, `listIncompleteUploads`, `listObjects`, `listObjectsV2`, `makeBucket`, `presignedGetObject`, `presignedPostPolicy`, `presignedPutObject`, `presignedUrl`, `putObject`, `removeBucket`, `removeFile`, `removeIncompleteUpload`, `removeObject`, `removeObjects`, `statObject`, `uploadFile`
- `places` — `_getFeatureCollectionFromGeom`, `_getGeometryArea`, `count`, `create`, `createMany`, `find`, `findOne`, `get`, `getHistory`, `list`, `listDeleted`, `populateByProp`, `remove`, `replace`, `resolve`, `setTags`, `update`, `updateForms`
- `places.histories` — `_getFeatureCollectionFromGeom`, `_getGeometryArea`, `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `requests` — `_getFeatureCollectionFromGeom`, `_getGeometryArea`, `count`, `create`, `createMany`, `find`, `findOne`, `generateGdb`, `generateGeojson`, `generateGpkg`, `generatePdf`, `generateShp`, `get`, `getDeleted`, `getExpertSpecies`, `getExpertsIds`, `getExpertsIdsBySpecies`, `getGeojson`, `getHistory`, `getInfomationalFormsByRequest`, `getPlacesByRequest`, `getRequestPdf`, `getTasks`, `getTasksCount`, `isExpertUser`, `list`, `my`, `populateByProp`, `remove`, `replace`, `requestStats`, `resolve`, `setAutoAssign`, `update`, `upload`
- `requests.histories` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `seed` — `criteria`, `fake`, `real`
- `tags` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `taxonomies` — `count`, `find`, `findBySpeciesId`, `findOne`, `list`, `populateByProp`, `refresh`, `replace`, `resolve`, `search`, `tree`
- `taxonomies.classes` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `taxonomies.kingdoms` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `replace`, `resolve`, `update`
- `taxonomies.phylums` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`
- `taxonomies.species` — `count`, `create`, `createMany`, `find`, `findOne`, `get`, `getPublicItem`, `getPublicItems`, `list`, `populateByProp`, `remove`, `replace`, `resolve`, `update`, `upload`
- `tenantUsers` — `addUser`, `count`, `create`, `createMany`, `createRelationshipsIfNeeded`, `find`, `findByTenant`, `findByUser`, `findIdsByTenant`, `findIdsByUser`, `findOne`, `get`, `getByTenant`, `getProfile`, `getProfiles`, `getRole`, `list`, `populateByProp`, `remove`, `removeTenants`, `removeUser`, `removeUsers`, `replace`, `resolve`, `update`, `updateUser`, `userExistsInTenant`
- `tenants` — `count`, `create`, `createMany`, `find`, `findOne`, `findOrCreate`, `get`, `invite`, `list`, `populateByProp`, `remove`, `removeTenant`, `replace`, `resolve`, `update`
- `users` — `count`, `create`, `createMany`, `find`, `findOne`, `findOrCreate`, `get`, `getExperts`, `getTasksCounts`, `impersonate`, `invite`, `list`, `populateByProp`, `remove`, `removeUser`, `replace`, `resolve`, `resolveByAuthUser`, `update`, `updateUser`

## Verification

Point `DB_CONNECTION` at a disposable local PostGIS database. The gateway regression suite uses synthetic rows, loopback HTTP and an in-process auth client. No external auth service is required.

```bash
yarn db:migrate
yarn jest --runInBand services/membership-security.spec.ts
POSTMARK_KEY=synthetic-local-test yarn test --runInBand
yarn build
```

The coordinator also checked `biip-admin-web` at `73cc2381768bb7207963ce4361c0055d735641f7`. All 112 resource-based URL patterns extracted from `src/modules/species/api.ts` matched the retained alias registry, using representative IDs and PDF generation for dynamic path segments. Its tenant forms submit contact and company details, and no species-module call site references the internal group relationship helpers. This is a static compatibility check, not an end-to-end browser test. The `biip-rusys-web` mirror is unavailable and was not checked.

The full Node 24 run passed 387 tests in 24 suites. A coordinator rerun on Node 18 passed all 54 membership tests and 386 tests overall; the unrelated vector-export test `writeVectorExportLayerFiles > lets a loader failure through after the files it opened are let go` fails with `Cannot call write after a stream was destroyed`. The same test fails on unchanged `origin/main` under Node 18. Build and lint pass on Node 18.

Any caller using an action-name URL needs a declared alias to use the HTTP gateway.
