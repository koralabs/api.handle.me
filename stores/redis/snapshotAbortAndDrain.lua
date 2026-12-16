-- Offline prototype only. No live snapshot worker calls this function.
-- confirmAbort must execute a ticket-fenced abort or successor reconfirmation.
-- drain must use the ticket- and lease-fenced registry selector and batch
-- cleanup. The callbacks are trusted; this function cannot authenticate them.
-- Success describes registered keys at selection time, not the full prefix or
-- continued ownership, and never authorizes deleting the retained ticket.
return function(confirmAbort, drain)
  local abortOk, status = pcall(confirmAbort)
  if not abortOk or (status ~= 1 and status ~= 2) then return 'hold-abort-unconfirmed' end
  local drainOk, result = pcall(drain)
  if not drainOk or result ~= 'registered-keys-empty-ticket-retained' then return 'hold-drain-unconfirmed' end
  return 'registered-keys-empty-ticket-retained'
end
