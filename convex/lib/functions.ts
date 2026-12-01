import {
  internalMutationGeneric,
  makeFunctionReference,
  mutationGeneric,
  queryGeneric,
  type DataModelFromSchemaDefinition,
  type MutationBuilder,
  type QueryBuilder,
} from "convex/server";
import type schema from "../schema";

/**
 * Typed Convex function builders (Stage 8.8) - the same thing `convex/_generated/server` provides,
 * written out so the project needs NO Convex deployment for code generation (`npx convex codegen`
 * requires one). Built only from Convex's public generic builders + the schema's types.
 */
export type DataModel = DataModelFromSchemaDefinition<typeof schema>;

export const query = queryGeneric as QueryBuilder<DataModel, "public">;
export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
export const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;

/** Reference to the internal purge mutation (for the cron), by its Convex path. */
export const purgeExpiredTokensRef = makeFunctionReference<
  "mutation",
  Record<string, never>,
  number
>("tokens:purgeExpiredTokens");
