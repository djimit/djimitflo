import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { agendaObservation, observeSearch } from '../services/commons-agenda-observation';

let db: Database.Database;
beforeEach(() => {
  db = new Database(':memory:');
  vi.stubEnv('COMMONS_CONTRIBUTION_REVIEW_MODE','shadow');
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); });

it('does not renew the original hour or join changed inputs', () => {
  observeSearch(db,['a'],false,false,10,0);
  observeSearch(db,['a'],false,false,12,3599999);
  observeSearch(db,['a'],true,false,4,3600000);
  observeSearch(db,['b'],false,false,2,3600001);
  observeSearch(db,['c'],true,false,1,3600002);
  expect(agendaObservation(db,3600002)).toMatchObject({searches:5,repeats:1,repeat_ms:12,recovered:0});
  expect(agendaObservation(db,3600002+86400000)).toBeNull();
});

it('bounds state and isolates handles, errors and clock rollbacks', () => {
  const other = new Database(':memory:');
  try {
    for (let n=0;n<257;n++) observeSearch(db,[String(n)],false,false,1,n);
    expect(agendaObservation(other,257)).toBeNull();
    observeSearch(db,['0'],true,false,1,257);
    observeSearch(db,['1'],false,true,1,258);
    observeSearch(db,['1'],true,false,1,259);
    expect(agendaObservation(db,259)).toMatchObject({evictions:1,recovered:0,incomplete:1});
    observeSearch(db,['2'],false,false,1,1);
    expect(agendaObservation(db,1)).toMatchObject({searches:1,repeats:0});
  } finally { other.close(); }
});

it('does nothing for unknown or acting modes', () => {
  for (const mode of ['off','on','enforce','SHADOW']) {
    vi.stubEnv('COMMONS_CONTRIBUTION_REVIEW_MODE',mode);
    observeSearch(db,['a'],false,false,1);
    expect(agendaObservation(db)).toBeNull();
  }
});

it('sees four-hour repeats and recoveries independently of the original hourly window', () => {
  const hour=3600000;
  observeSearch(db,['a'],false,false,10,0);
  observeSearch(db,['b'],false,false,10,0);
  observeSearch(db,['a'],false,false,9,4*hour);
  observeSearch(db,['b'],true,false,5,4*hour);
  expect(agendaObservation(db,4*hour)).toMatchObject({
    repeats:0,recovered:0,six_hour:{repeats:1,recovered:1,repeat_ms:9},
  });
  observeSearch(db,['a'],true,false,5,6*hour);
  expect(agendaObservation(db,6*hour)?.six_hour.recovered).toBe(1);
});
