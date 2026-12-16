-- Offline prototype only. discover must return a pointer string; read must run
-- the pointer-checked image read and return 0 when the pointer changed. These
-- callbacks are trusted boundaries. Unknown replies hold, never become images.
return function(discover, read, budget)
  if type(budget) ~= 'number' or budget % 1 ~= 0 or budget < 1 or budget > 8 then return 'hold-invalid-budget' end
  for _ = 1, budget do
    local ok, pointer = pcall(discover)
    if not ok or type(pointer) ~= 'string' or pointer == '' then return 'hold-discovery-unknown' end
    local readOk, value = pcall(read, pointer)
    if not readOk then return 'hold-read-unknown' end
    if type(value) == 'string' and value ~= '' then return 'image', value end
    if value == -2 then return 'hold-invalid-image' end
    if value ~= 0 then return 'hold-read-unknown' end
  end
  return 'hold-budget-exhausted'
end
