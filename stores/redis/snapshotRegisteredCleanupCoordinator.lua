-- Offline prototype only. No live snapshot worker calls this function.
-- selectBatch executes the fenced snapshotCleanupSelect.lua for an already
-- aborted ticket and returns its Redis array. cleanBatch executes the separately
-- fenced snapshotCleanupRegistered.lua with the selected keys as KEYS.
-- An empty selection concerns the intact registry only, not the entire prefix.
return function(selectBatch, cleanBatch, maxBatches)
  if type(maxBatches) ~= 'number' or maxBatches ~= math.floor(maxBatches) or maxBatches < 1 or maxBatches > 64 then
    return 'hold-invalid-budget'
  end
  for _ = 1, maxBatches do
    local ok, selection = pcall(selectBatch)
    if not ok or type(selection) ~= 'table' or selection[1] ~= 1 then return 'hold-selection-unconfirmed' end
    local length, count = 0, 0
    for index in pairs(selection) do
      if type(index) ~= 'number' or index ~= math.floor(index) or index < 1 or index > 65 then
        return 'hold-selection-unconfirmed'
      end
      length, count = math.max(length, index), count + 1
    end
    if count ~= length then return 'hold-selection-unconfirmed' end
    local keys, seen = {}, {}
    for i = 2, length do
      local key = selection[i]
      if type(key) ~= 'string' or key == '' or seen[key] then return 'hold-selection-unconfirmed' end
      seen[key] = true
      keys[#keys + 1] = key
    end
    if #keys == 0 then return 'registered-keys-empty-ticket-retained' end
    local cleanedOk, cleaned = pcall(cleanBatch, keys)
    if not cleanedOk or cleaned ~= #keys then return 'hold-cleanup-unconfirmed' end
  end
  -- Do not claim completion from the last successful batch: reselect next time.
  return 'hold-batch-budget'
end
