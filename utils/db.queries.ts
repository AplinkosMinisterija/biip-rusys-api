import knex, { Knex } from 'knex';
import _, { snakeCase } from 'lodash';
import { areaQuery, asGeoJsonQuery } from 'moleculer-postgis';
import moment from 'moment';
import config from '../knexfile';
import { FormStatus, queryBooleanPlain } from '../types';

let knexAdapter: Knex;
const getAdapter = () => {
  if (knexAdapter) return knexAdapter;

  knexAdapter = knex(config);
  return knexAdapter;
};

function getRequestsWithSpeciesQuery(ids: number[]) {
  const knex = getAdapter();

  const parsedTaxonomies = knex
    .select(
      'requests.id',
      'requests.geom',
      'requests.speciesTypes',
      knex.raw(`(jsonb_array_elements(requests.taxonomies)->>'id')::numeric as taxonomy_id`),
      knex.raw(`jsonb_array_elements(requests.taxonomies)->>'taxonomy' as taxonomy_type`),
      knex.raw(
        `to_timestamp(to_date(coalesce(requests.data::json->>'receiveDate', to_char(NOW(), 'YYYY-MM-DD')), 'YYYY-MM-DD') || ' 23:59:59', 'YYYY-MM-DD HH24:MI:SS') as date_to`,
      ),
    )
    .from('requests');

  const query = knex
    .select(
      'requests.id',
      'requests.geom',
      'requests.dateTo',
      knex.raw(`array_agg(ta.species_id) as species_ids`),
    )
    .from(parsedTaxonomies.as('requests'))
    .leftJoin(
      'taxonomiesAll as ta',
      'requests.taxonomyId',
      knex.raw(`
        case 
          when requests.taxonomy_type='KINGDOM' then ta.kingdom_id
          when requests.taxonomy_type='PHYLUM' then ta.phylum_id 
          when requests.taxonomy_type='CLASS' then ta.class_id
          when requests.taxonomy_type='SPECIES' then ta.species_id
        end
        `),
    )
    .where(knex.raw('requests.species_types @> to_jsonb(ta.species_type)'))
    .where(knex.raw(`ta.${queryBooleanPlain('speciesIsHidden', false)}`))
    .groupBy('requests.id', 'requests.geom', 'requests.dateTo');

  if (ids?.length) {
    parsedTaxonomies.whereIn('requests.id', ids);
  }

  return query;
}

export async function getPlacesAndFromsByRequestsIds(requestIds?: number[]): Promise<
  {
    id: number;
    forms: number[];
    places: number[];
    speciesIds: number[];
  }[]
> {
  const response = await getRequestsWithSpeciesQuery(requestIds);

  const places = await Promise.all(
    response.map((r) =>
      getPlacesByRequestIds([r.id], r.speciesIds, r.dateTo).then((data) => ({
        request: r.id,
        places: data.map((p) => p.id),
      })),
    ),
  );
  const informationalForms = await Promise.all(
    response.map((r) =>
      getInformationalFormsByRequestIds([r.id], r.speciesIds, r.dateTo).then((data) => ({
        request: r.id,
        forms: data.map((f) => f.id),
      })),
    ),
  );

  return response.map((r: any) => ({
    id: r.id,
    forms: informationalForms.find((f) => f.request === r.id)?.forms || [],
    places: places.find((f) => f.request === r.id)?.places || [],
    speciesIds: r.speciesIds,
  }));
}

export function getPlacesByRequestIdsCount(ids: number[], species?: number[], date?: string) {
  const knex = getAdapter();

  return knex.count('*').from(getPlacesByRequestIds(ids, species, date)).first();
}

export function getPlacesByRequestIds(
  ids: number[],
  species?: number[],
  date?: string,
  opts?: {
    limit?: number;
    offset?: number;
    pdfOrder?: boolean;
    placeIds?: number[];
    refsOnly?: boolean;
  },
) {
  const knex = getAdapter();
  const requestsTable = 'requests';
  const placesTable = 'places';
  const endOfDate = date && moment(date).endOf('day').format();

  const query = knex
    .select(
      `${placesTable}.id`,
      // What QGIS draws: this view, refreshed after places.geom, filtered as the sris and inva layers filter it.
      knex.raw(
        `coalesce((select md5(ST_AsBinary(drawn.geom)) from places_with_taxonomies drawn where drawn.id = ${placesTable}.id and drawn.deleted_at is null and drawn.relevant_forms_count > 0 and drawn.species_is_hidden is not true), 'undrawn') as geom_hash`,
      ),
    )
    .from(requestsTable)
    .whereIn(`${requestsTable}.id`, ids)
    .where(knex.raw(`${placesTable}.species_id in ('${species.join("','")}')`))
    .whereNull(`${placesTable}.deletedAt`)
    .orderBy(`${placesTable}.id`, 'asc');

  const intersectsQuery = (tableName: string) => {
    return knex.raw(`st_intersects(${requestsTable}.geom, ${tableName}.geom)`);
  };

  const geomQuery = (tableName: string) => {
    return knex.raw(
      asGeoJsonQuery(`${tableName}.geom`, 'geom', 3346, {
        digits: 2,
        options: 0,
      }),
    );
  };

  if (!date) {
    query
      .select(geomQuery(placesTable))
      .join(placesTable, intersectsQuery(placesTable))
      .groupBy(`${placesTable}.id`);
  } else {
    const placeHistoryTable = 'placeHistories';
    const snakePlaceHistoryTable = _.snakeCase(placeHistoryTable);
    const matchesTable = 'matches';

    date = moment(date).endOf('day').format();
    function placeHistoryQuery() {
      this.select(knex.raw('distinct(items.place_id) as place_id'), 'items.geom')
        .from(function () {
          this.select(
            knex.raw(`distinct on(${snakePlaceHistoryTable}.place_id) place_id`),
            `${placeHistoryTable}.geom`,
            `${placeHistoryTable}.createdAt`,
          )
            .from(placeHistoryTable)
            .where(`${placeHistoryTable}.createdAt`, '<=', date)
            .orderBy(`${placeHistoryTable}.placeId`)
            .orderBy(`${placeHistoryTable}.createdAt`, 'desc')
            .as('items');
          // Postgres does not push the outer id filter through DISTINCT ON, so each chunk scanned every history.
          if (opts?.placeIds) this.whereIn(`${placeHistoryTable}.placeId`, opts.placeIds);
        })
        .as(matchesTable);
    }

    query
      .select(geomQuery(matchesTable))
      .join(placeHistoryQuery, intersectsQuery(matchesTable))
      .join(placesTable, `${matchesTable}.placeId`, `${placesTable}.id`);
  }

  if (opts?.placeIds) query.whereIn(`${placesTable}.id`, opts.placeIds);

  const paged = opts?.pdfOrder && endOfDate ? inPdfOrder(query, endOfDate, opts.refsOnly) : query;

  if (opts?.offset) paged.offset(opts.offset);
  if (opts?.limit) paged.limit(opts.limit);

  return paged;
}

// Same order as utils/pdf/order.ts › comparePlacesForPdf; a place with no relevant form sorts as observed today.
function inPdfOrder(query: Knex.QueryBuilder, endOfDate: string, refsOnly = false) {
  const knex = getAdapter();
  const lastObserved = knex('approved_forms')
    .select('place_id', knex.raw(`max((observed_at at time zone 'Europe/Vilnius')::date) as day`))
    .whereRaw(queryBooleanPlain('isRelevant', true))
    .where('created_at', '<=', endOfDate)
    .groupBy('place_id')
    .as('last_observed');

  return knex
    .select(refsOnly ? ['matched.id', 'matched.geom_hash'] : 'matched.*')
    .from(query.clearOrder().as('matched'))
    .leftJoin(lastObserved, 'last_observed.place_id', 'matched.id')
    .orderByRaw('last_observed.day desc nulls first')
    .orderBy('matched.id', 'asc');
}

export function getFormsByDateAndPlaceIds(ids: number[], date: string) {
  const formsTable = 'approvedForms';
  const knex = getAdapter();
  date = moment(date).endOf('day').format();

  const query = knex
    .select(
      `${formsTable}.*`,
      knex.raw(
        asGeoJsonQuery(`${snakeCase(formsTable)}.geom`, 'geom', 3346, {
          digits: 2,
          options: 0,
        }),
      ),
      knex.raw(areaQuery(`${snakeCase(formsTable)}.geom`, 'area', 3346)),
    )
    .from(formsTable)
    .whereIn(`${formsTable}.placeId`, ids)
    .where(knex.raw(`${snakeCase(formsTable)}.${queryBooleanPlain('isRelevant', true)}`))
    .where(`${formsTable}.createdAt`, '<=', date);

  return query;
}

export function getInformationalFormsByRequestIdsCount(
  ids: number[],
  species?: number[],
  date?: string,
) {
  const knex = getAdapter();

  return knex.count('*').from(getInformationalFormsByRequestIds(ids, species, date)).first();
}
export function getInformationalFormsByRequestIds(
  ids: number[],
  species?: number[],
  date?: string,
  opts?: {
    limit?: number;
    offset?: number;
  },
) {
  const requestsTable = 'requests';
  const formsTable = 'approvedForms';
  const knex = getAdapter();

  const intersectsQuery = (tableName: string) => {
    return knex.raw(`st_intersects(${requestsTable}.geom, ${snakeCase(tableName)}.geom)`);
  };

  const geomQuery = (tableName: string) => {
    return knex.raw(
      asGeoJsonQuery(`${snakeCase(tableName)}.geom`, 'geom', 3346, {
        digits: 2,
        options: 0,
      }),
    );
  };

  const requestsGeom = knex
    .select(knex.raw(`ST_Union(${requestsTable}.geom) as geom`))
    .from(requestsTable)
    .whereIn(`${requestsTable}.id`, ids);

  const query = knex
    .select(`${formsTable}.id`, geomQuery(formsTable))
    .from(formsTable)
    .join(requestsGeom.as(requestsTable), intersectsQuery(formsTable))
    .where(knex.raw(`${snakeCase(formsTable)}.${queryBooleanPlain('isInformational', true)}`))
    .where(knex.raw(`${snakeCase(formsTable)}.${queryBooleanPlain('isRelevant', true)}`))
    .whereIn(`${formsTable}.speciesId`, species)
    .orderBy(`${formsTable}.id`, 'asc');

  if (date) {
    date = moment(date).endOf('day').format();
    query.where(`${formsTable}.createdAt`, '<=', date);
  }

  if (opts?.offset) query.offset(opts.offset);
  if (opts?.limit) query.limit(opts.limit);

  return query;
}

export function getMapsGridStatsQuery(itemsTable: string) {
  const adapter = getAdapter();
  const gridTable = 'mapsHexagonGrid';
  const table = adapter.table(gridTable);
  const query = table
    .select(`${gridTable}.id`)
    .count(`${itemsTable}.id`)
    .join(itemsTable, function () {
      const placeGeom = `ST_Centroid(${snakeCase(itemsTable)}.geom)`;
      const gridGeom = `${snakeCase(gridTable)}.geom`;
      this.on(adapter.raw(`ST_INTERSECTS(${gridGeom}, ${placeGeom})`));
    })
    .groupBy(`${gridTable}.id`);

  return query;
}

export async function geometriesIntersectLithuania(geometries: unknown[]): Promise<boolean> {
  if (!geometries?.length) return true;

  const knex = getAdapter();
  const { rows } = await knex.raw(
    `SELECT bool_and(EXISTS (
       SELECT 1 FROM lithuania_boundary b
       WHERE ST_Intersects(b.geom, ST_SetSRID(ST_GeomFromGeoJSON(g), 3346))
     )) AS inside
     FROM unnest(?::text[]) AS g`,
    [geometries.map((geometry) => JSON.stringify(geometry))],
  );

  return rows?.[0]?.inside === true;
}

// The map layers take id lists, so an observer's own data is two of them: the places their
// approved forms feed, and their own single observations.
// withNoQuantityForms adds "tyrinėta, bet nerasta" forms, which have neither a place nor the
// informational flag, for the map's "only my data" view.
export async function getPlacesAndFormsByAuthor(
  userId: number,
  { withNoQuantityForms = false }: { withNoQuantityForms?: boolean } = {},
) {
  const knex = getAdapter();
  const formsTable = 'forms';
  const placesTable = 'places';
  const taxonomiesTable = 'taxonomiesAll';

  const rows: Array<{ id: number; placeId: number | null; isInformational: boolean }> = await knex
    .select(`${formsTable}.id`, `${formsTable}.placeId`, `${formsTable}.isInformational`)
    .from(formsTable)
    .leftJoin(placesTable, `${placesTable}.id`, `${formsTable}.placeId`)
    .join(`${taxonomiesTable} as ta`, 'ta.speciesId', `${formsTable}.speciesId`)
    .where(`${formsTable}.createdBy`, userId)
    .where(`${formsTable}.status`, FormStatus.APPROVED)
    .where(knex.raw(`${snakeCase(formsTable)}.${queryBooleanPlain('isRelevant', true)}`))
    // A species hidden after the fact stays hidden here too, exactly as on the request path.
    .where(knex.raw(`ta.${queryBooleanPlain('speciesIsHidden', false)}`))
    .whereNull(`${formsTable}.deletedAt`)
    .whereNull(`${placesTable}.deletedAt`);

  const own = rows.reduce(
    (acc: { places: number[]; forms: number[] }, row) => {
      if (row.isInformational) {
        acc.forms.push(row.id);
      } else if (row.placeId) {
        acc.places.push(row.placeId);
      } else if (withNoQuantityForms) {
        acc.forms.push(row.id);
      }

      return acc;
    },
    { places: [], forms: [] },
  );

  return { places: _.uniq(own.places), forms: _.uniq(own.forms) };
}
