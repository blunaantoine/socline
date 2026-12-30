import { db } from './src/lib/db';
async function main() {
  const u = await db.user.findUnique({ where: { phone: '91334455' } });
  if (u) {
    await db.service.deleteMany({ where: { name: 'Lavage Station Test' } });
    await db.station.deleteMany({ where: { name: 'Station Test Alpha' } });
    await db.user.delete({ where: { id: u.id } });
  }
  const w = await db.washer.findFirst({});
  if (w) await db.washer.update({ where: { id: w.id }, data: { cashDebt: 0, commissionDueAt: null } });
  console.log('reset OK');
}
main().finally(() => db.$disconnect());
