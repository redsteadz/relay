import type { Category, CategoryCreateRequest } from "@relay/contracts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";

import { useDeviceCaptureMode } from "@/features/device-capture/hooks/useDeviceCaptureCapabilities";
import { notifyArchiveChanged } from "@/lib/archive-change-signal";
import { createCategory, deleteCategory, listCategories, updateCategory } from "@/lib/categories";
import {
  createLocalCategory,
  deleteLocalCategory,
  listLocalCategories,
  localStoreSupported,
  openLocalStore,
  reorderLocalCategories,
  updateLocalCategory,
} from "@/lib/local-store";

import { nextCategorySortOrder } from "../models/categoryManagementPresentation";

type CategoryAction = {
  categoryId?: string;
  run: () => Promise<void>;
};

function queryKey(tenantId: string | undefined) {
  return ["categories", tenantId] as const;
}

export function useCategoryManagement(
  client: SupabaseClient | undefined,
  userId: string | undefined,
) {
  const mode = useDeviceCaptureMode();
  const localTenantId =
    client === undefined && userId === undefined && localStoreSupported()
      ? mode.tenantId
      : undefined;
  const isLocal = localTenantId !== undefined;
  const tenantKey = userId ?? localTenantId;
  const available = isLocal || (client !== undefined && userId !== undefined);

  const queryClient = useQueryClient();
  const query = useQuery({
    enabled: available,
    queryFn: () => {
      if (isLocal) {
        return openLocalStore().then((database) =>
          listLocalCategories(database, localTenantId, { includeArchived: true }),
        );
      }
      return listCategories(client as SupabaseClient, { includeArchived: true });
    },
    queryKey: queryKey(tenantKey),
  });
  const mutation = useMutation({
    mutationFn: (action: CategoryAction) => action.run(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKey(tenantKey) });
      notifyArchiveChanged("all");
    },
  });

  const categories = useMemo(() => query.data ?? [], [query.data]);
  // Memoized because callers derive from these on every render -- the inbox groups its whole list
  // by category -- and a fresh array each time turns those derivations into per-render work.
  const activeCustom = useMemo(
    () => categories.filter((category) => !category.isSystem && category.archivedAt === undefined),
    [categories],
  );
  const archivedCustom = useMemo(
    () => categories.filter((category) => !category.isSystem && category.archivedAt !== undefined),
    [categories],
  );
  const systemCategories = useMemo(
    () => categories.filter((category) => category.isSystem),
    [categories],
  );

  function run(action: CategoryAction) {
    mutation.reset();
    return mutation.mutateAsync(action);
  }

  return {
    activeCustom,
    archivedCustom,
    available,
    clearError: mutation.reset,
    create: (request: CategoryCreateRequest) => {
      const sortOrder = nextCategorySortOrder(categories);
      return run({
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await createLocalCategory(database, localTenantId, {
              ...request,
              sortOrder,
            });
            return;
          }
          if (client === undefined || userId === undefined) throw new Error("Not authenticated");
          await createCategory(client, userId, {
            ...request,
            sortOrder,
          });
        },
      });
    },
    error: mutation.error ?? query.error,
    hasData: query.data !== undefined,
    isLoading: query.isFetching && query.data === undefined,
    isMutating: mutation.isPending,
    loadError: query.error,
    move: (category: Category, direction: -1 | 1) => {
      const currentIndex = activeCustom.findIndex((item) => item.id === category.id);
      const targetIndex = currentIndex + direction;
      if (!available || targetIndex < 0 || targetIndex >= activeCustom.length) {
        return Promise.resolve();
      }
      const reordered = [...activeCustom];
      const [moved] = reordered.splice(currentIndex, 1);
      if (moved === undefined) return Promise.resolve();
      reordered.splice(targetIndex, 0, moved);
      return run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await reorderLocalCategories(
              database,
              localTenantId,
              reordered.map((item) => item.id),
            );
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await Promise.all(
            reordered.map((item, index) =>
              item.sortOrder === index
                ? Promise.resolve()
                : updateCategory(client, item.id, { sortOrder: index }),
            ),
          );
        },
      });
    },
    refresh: query.refetch,
    operationError: mutation.error,
    remove: (category: Category) =>
      run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await deleteLocalCategory(database, localTenantId, category.id);
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await deleteCategory(client, category.id);
        },
      }),
    restore: (category: Category) =>
      run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await updateLocalCategory(database, localTenantId, category.id, { archived: false });
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await updateCategory(client, category.id, { archived: false });
        },
      }),
    save: (category: Category, request: CategoryCreateRequest) =>
      run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await updateLocalCategory(database, localTenantId, category.id, {
              description: request.description ?? null,
              name: request.name,
              quietByDefault: request.quietByDefault,
            });
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await updateCategory(client, category.id, {
            description: request.description ?? null,
            name: request.name,
            quietByDefault: request.quietByDefault,
          });
        },
      }),
    setArchived: (category: Category) =>
      run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await updateLocalCategory(database, localTenantId, category.id, { archived: true });
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await updateCategory(client, category.id, { archived: true });
        },
      }),
    setQuiet: (category: Category, quietByDefault: boolean) =>
      run({
        categoryId: category.id,
        run: async () => {
          if (isLocal) {
            const database = await openLocalStore();
            await updateLocalCategory(database, localTenantId, category.id, {
              quietByDefault,
            });
            return;
          }
          if (client === undefined) throw new Error("Not authenticated");
          await updateCategory(client, category.id, { quietByDefault });
        },
      }),
    systemCategories,
  };
}
