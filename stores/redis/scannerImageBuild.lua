-- Offline experiment only: base must already be a complete, trusted enumeration.
-- Values are opaque typed bytes, not validated Redis DUMP payloads. This module
-- does not enumerate, fence, authenticate, stage or publish a real scanner.
local allowed={string=true,hash=true,set=true,zset=true}
local function dense(items)
  if type(items)~='table' then return false end
  local count=0
  for k in pairs(items) do
    if type(k)~='number' or k%1~=0 or k<1 then return false end
    count=count+1
  end
  return count==#items
end
local function field(value) return tostring(#value)..':'..value end
local function hex(value) return type(value)=='string' and #value==64 and not value:find('[^0-9a-f]') end
local function metadata(m)
  return type(m)=='table' and type(m.generation)=='string' and m.generation~='' and hex(m.cursorHash) and
    type(m.cursorSlot)=='number' and m.cursorSlot%1==0 and m.cursorSlot>=0 and m.cursorSlot<=9007199254740991 and hex(m.root)
end
local function build(base, changes, meta)
  assert(dense(base) and dense(changes) and metadata(meta),'invalid image input')
  local values, seen={},{}
  for _,item in ipairs(base) do
    assert(type(item)=='table' and type(item.key)=='string' and item.key~='' and not values[item.key] and
      allowed[item.kind] and type(item.value)=='string','invalid base record')
    values[item.key]={kind=item.kind,value=item.value}
  end
  for _,item in ipairs(changes) do
    assert(type(item)=='table' and type(item.key)=='string' and item.key~='' and not seen[item.key],'invalid change')
    seen[item.key]=true
    if item.op=='delete' then
      assert(item.kind==nil and item.value==nil,'invalid delete'); values[item.key]=nil
    else
      assert(item.op=='put' and allowed[item.kind] and type(item.value)=='string','invalid put')
      values[item.key]={kind=item.kind,value=item.value}
    end
  end
  local keys={}; for key in pairs(values) do keys[#keys+1]=key end; table.sort(keys)
  local parts={'scanner-image-v1;',field(meta.generation),field(meta.cursorHash),field(string.format('%.0f',meta.cursorSlot)),field(meta.root),field(tostring(#keys))}
  for _,key in ipairs(keys) do
    local value=values[key]
    parts[#parts+1]=field(key); parts[#parts+1]=field(value.kind); parts[#parts+1]=field(value.value)
  end
  return table.concat(parts)
end
local function decode(data)
  assert(type(data)=='string' and data:sub(1,17)=='scanner-image-v1;','invalid image')
  local offset=18
  local function nextField()
    local colon=data:find(':',offset,true); assert(colon,'truncated image')
    local length=data:sub(offset,colon-1)
    assert(length:match('^%d+$') and (#length==1 or length:sub(1,1)~='0'),'invalid field length')
    local n=tonumber(length); assert(n and n<=#data-colon,'truncated field')
    offset=colon+1+n; return data:sub(colon+1,colon+n)
  end
  local generation,cursorHash,slot,root=nextField(),nextField(),nextField(),nextField()
  assert(slot:match('^%d+$') and (#slot==1 or slot:sub(1,1)~='0'),'invalid slot')
  local m={generation=generation,cursorHash=cursorHash,cursorSlot=tonumber(slot),root=root}
  assert(metadata(m),'invalid image metadata')
  local count=nextField(); assert(count:match('^%d+$') and (#count==1 or count:sub(1,1)~='0'),'invalid record count')
  count=tonumber(count); assert(count and count<=#data,'invalid record count')
  local records, last={},nil
  for _=1,count do
    local key,kind,value=nextField(),nextField(),nextField()
    assert(key~='' and (not last or last<key) and allowed[kind],'invalid image record')
    records[#records+1]={key=key,kind=kind,value=value}; last=key
  end
  assert(offset==#data+1,'trailing image data')
  return m, records
end
return {build=build,decode=decode}
