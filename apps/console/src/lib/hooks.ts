import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { ApiError, type CommandResult, api, describeError } from "./api";
import { shortHash } from "./format";
import { useToast } from "./toast";

/** Reads a resource of the API. The path is the cache key. */
export function useApi<T>(path: string, options: { enabled?: boolean; refetchMs?: number } = {}) {
  return useQuery({
    queryKey: [path],
    queryFn: () => api.get<T>(path),
    enabled: options.enabled ?? true,
    refetchInterval: options.refetchMs,
  });
}

interface Command {
  path: string;
  body?: unknown;
  /** What happened, shown once the network has settled it. */
  done: string;
}

/**
 * Idempotency keys of commands whose outcome is not known yet: no answer came back, or the API was still
 * settling the command. Sending the same command again reuses its key, so the API answers with the outcome of
 * the first attempt instead of settling it twice. A command is the same when its path and body are.
 */
const unsettledKeys = new Map<string, string>();

const signatureOf = (command: Command) => `${command.path} ${JSON.stringify(command.body ?? {})}`;

/** 128 random bits as hex. `crypto.randomUUID` needs a secure origin; this works on any. */
const newKey = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

const inProgress = (error: unknown) => error instanceof ApiError && error.code === "COMMAND_IN_PROGRESS";

/**
 * The command may have been settled: the request never got an answer from the API (a network failure, or a
 * proxy answering without the API's error body), or the API is still working on it.
 */
const outcomeUnknown = (error: unknown) => !(error instanceof ApiError) || error.code === "ERROR" || inProgress(error);

/** The API asks to come back after two seconds while a command with the same key is running. */
const IN_PROGRESS_RETRIES = 10;
const IN_PROGRESS_DELAY_MS = 2_000;

/**
 * Submits a command. On success every cached resource is refreshed, since one transaction can move
 * balances, positions and the ledger at once.
 */
export function useCommand(onSettled?: () => void) {
  const queryClient = useQueryClient();
  const { notify } = useToast();

  return useMutation({
    mutationFn: (command: Command) => {
      const signature = signatureOf(command);
      const key = unsettledKeys.get(signature) ?? newKey();
      unsettledKeys.set(signature, key);
      return api.post<CommandResult>(command.path, command.body, key);
    },
    retry: (failures, error) => inProgress(error) && failures < IN_PROGRESS_RETRIES,
    retryDelay: IN_PROGRESS_DELAY_MS,
    onSuccess: async (result, command) => {
      unsettledKeys.delete(signatureOf(command));
      await queryClient.invalidateQueries();
      const detail = result.txHash
        ? [
            `Block ${result.blockNumber}`,
            shortHash(result.txHash),
            result.indexed === false ? "figures update in a moment" : "",
          ]
            .filter(Boolean)
            .join(" · ")
        : undefined;
      notify("good", command.done, detail);
      onSettled?.();
    },
    onError: (error, command) => {
      if (outcomeUnknown(error)) {
        notify(
          "critical",
          "The outcome is not known yet",
          "Send the same command again to learn how it ended: it is never settled twice.",
        );
        return;
      }
      unsettledKeys.delete(signatureOf(command));
      notify("critical", "The command was not accepted", describeError(error));
    },
  });
}
