# make-fixture.py SOURCE.sqlite3 DEST.sqlite3 — benchmark DB from a COPY of the live one (never the live file):
# every conversation row, full content for the 5 largest recent chats and the 90 newest ordinary ones. Goals cleared.
import sqlite3, os, time, sys
src,dst=map(os.path.expanduser,sys.argv[1:3])
if os.path.exists(dst): sys.exit('exists: '+dst)
t=time.time(); d=sqlite3.connect(dst,isolation_level=None); d.execute('PRAGMA journal_mode=OFF'); d.execute('PRAGMA synchronous=OFF'); d.execute('PRAGMA cache_size=-400000')
d.execute("ATTACH ? AS s",(src,))
rows=d.execute("select type,name,tbl_name,sql from s.sqlite_master where sql is not null").fetchall()
virt=[r for r in rows if r[0]=='table' and r[3].upper().startswith('CREATE VIRTUAL')]
shadow=lambda n:any(n.startswith(v[1]+'_') for v in virt)
tables=[r for r in rows if r[0]=='table' and r not in virt and not shadow(r[1]) and not r[1].startswith('sqlite_')]
big=[r[0] for r in d.execute("select id from s.conversations where deleted_at is null and updated_at>1797000000000 order by content_bytes desc limit 5")]
mid=[r[0] for r in d.execute("select id from s.conversations where deleted_at is null and message_count>20 order by updated_at desc limit 90")]
ids=set(big+mid)
# Clones share blobs with their source: bring those owners along.
own={r[0] for r in d.execute("select distinct owner_conversation_id from s.message_blob_aliases where conversation_id in (%s)"%','.join('?'*len(ids)),tuple(ids))}
print('selected',len(ids),'owners',len(own-ids)); ids|=own
d.execute('BEGIN'); d.execute('create temp table pick(id text primary key)'); d.executemany('insert into pick values(?)',[(i,) for i in ids])
for _,n,_,sql in tables:
    d.execute(sql)
    cols=[c[1] for c in d.execute(f'pragma s.table_info({n})')]
    where=''
    if n!='conversations' and 'conversation_id' in cols: where=' where conversation_id in (select id from pick)'
    d.execute(f'insert into main."{n}" select * from s."{n}"{where}')
    print(f'{n:32s}',d.execute(f'select count(*) from main."{n}"').fetchone()[0],round(time.time()-t),'s',flush=True)
d.execute('update main.conversations set goal_json=null')
for v in virt:
    d.execute(v[3]); d.execute(f'insert into main."{v[1]}"(conversation_id,title) select id,title from main.conversations')
for ty in ('index','trigger','view'):
    for r in rows:
        if r[0]==ty: d.execute(r[3])
d.execute('COMMIT')
for p in ('user_version','application_id'): d.execute(f"pragma main.{p}={d.execute(f'pragma s.{p}').fetchone()[0]}")
d.execute('DETACH s'); d.execute('PRAGMA journal_mode=WAL'); d.close(); os.chmod(dst,0o600)
print('done',round(time.time()-t),'s',os.path.getsize(dst)/1e9,'GB')
