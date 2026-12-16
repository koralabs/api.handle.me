-- Offline integration prototype. No live snapshot worker calls this function.
-- abort must execute the ticket's fenced PREPARED -> ABORTED transition or
-- verify that the same ticket is already ABORTED (returning 1 or 2 respectively).
-- cleanup must be a trusted, ticket-fenced operation targeting only that ticket's
-- unique staging prefix. A result of 1 means it processed its selected scope;
-- 2 means that scope was already absent. Neither proves the whole prefix is clean.
-- Safety requires every publisher and staging write to check the ticket state in
-- the same server transition as its writes, or staging to be proven quiescent.
-- The legacy worker does not satisfy those requirements.
return function(abort, cleanup)
  local abortOk, status = pcall(abort)
  if not abortOk or (status ~= 1 and status ~= 2) then return 'hold-abort-unconfirmed' end
  local cleanupOk, cleaned = pcall(cleanup)
  if not cleanupOk or (cleaned ~= 1 and cleaned ~= 2) then return 'hold-cleanup-unconfirmed' end
  -- The aborted ticket remains; cleanup completion does not authorize its deletion.
  return 'cleanup-reported-ticket-retained'
end
