'use strict';
// Conflito verdadeiro na mesclagem de 3 vias: as duas máquinas escreveram o mesmo
// caminho. O desempate (mtime > msgId > assinatura) deve ser determinístico: rodando
// o merge das duas perspectivas (A vê B como remoto e vice-versa), ambas escolhem a
// MESMA versão e reportam o conflito.
const assert = require('assert');
const { mesclarIndices } = require('../src/sync');

const CAMINHO = '/prova.txt';
const base = { version: 1, rev: 5, nodes: [], meta: {} };

// nó de arquivo no formato do índice; as versões só diferem nos campos do cenário
const no = (size, mtime, msgId) => ({
  path: CAMINHO, type: 'file', size, ctime: 1000, mtime,
  parts: [{ msgId, chat: 'c1', dono: true }],
});
const indice = (rev, n) => ({ version: 1, rev, nodes: [n], meta: {} });

// conflitos pode vir como strings ou objetos {path}; aceita as duas formas
const conflitoReportado = (r) => Array.isArray(r.conflitos) &&
  r.conflitos.some((c) => c === CAMINHO || (c && c.path === CAMINHO));

// roda o merge das duas perspectivas e confere convergência + rev + conflito
function convergencia(nome, vA, vB, esperado) {
  const rA = mesclarIndices(base, indice(6, vA), indice(7, vB)); // perspectiva da máquina A
  const rB = mesclarIndices(base, indice(7, vB), indice(6, vA)); // perspectiva da máquina B
  const wA = rA.json.nodes.find((n) => n.path === CAMINHO);
  const wB = rB.json.nodes.find((n) => n.path === CAMINHO);
  assert.ok(wA, `${nome}: perspectiva A perdeu o arquivo`);
  assert.ok(wB, `${nome}: perspectiva B perdeu o arquivo`);
  assert.strictEqual(rA.json.nodes.length, 1, `${nome}: só o vencedor fica no índice`);
  assert.strictEqual(rB.json.nodes.length, 1, `${nome}: só o vencedor fica no índice`);
  assert.ok(esperado(wA), `${nome}: perspectiva A escolheu a versão errada: ${JSON.stringify(wA)}`);
  assert.ok(esperado(wB), `${nome}: perspectiva B escolheu a versão errada: ${JSON.stringify(wB)}`);
  assert.deepStrictEqual(wA, wB, `${nome}: as duas perspectivas não convergiram para a mesma versão`);
  // rev grows only when the local version wins (needs a repost); on a remote win
  // the remote one, rev only has to be at least max(incoming)
  assert.ok(rA.json.rev >= 7 && (rA.igualAoRemoto || rA.json.rev > 7), `${nome}: rev перспективы A некорректен (${rA.json.rev}, igual=${rA.igualAoRemoto})`);
  assert.ok(rB.json.rev >= 7 && (rB.igualAoRemoto || rB.json.rev > 7), `${nome}: rev перспективы B некорректен (${rB.json.rev}, igual=${rB.igualAoRemoto})`);
  assert.ok(conflitoReportado(rA), `${nome}: perspectiva A não reportou conflito em ${CAMINHO} (conflitos=${JSON.stringify(rA.conflitos)})`);
  assert.ok(conflitoReportado(rB), `${nome}: perspectiva B não reportou conflito em ${CAMINHO} (conflitos=${JSON.stringify(rB.conflitos)})`);
}

// 1) mtime diferentes: vence o mtime maior, em ambas as perspectivas
{
  const A = no(100, 200, 10); // mtime maior -> A vence
  const B = no(200, 100, 20);
  convergencia('mtime', A, B, (v) => v.mtime === 200 && v.size === 100);
  console.log('OK: conflito resolvido pelo maior mtime nas duas perspectivas');
}

// 2) mtime igual, msgId diferentes: vence o maior msgId
{
  const A = no(100, 150, 10);
  const B = no(200, 150, 20); // msgId maior -> B vence
  convergencia('msgId', A, B, (v) => v.mtime === 150 && v.parts[0].msgId === 20);
  console.log('OK: empate de mtime resolvido pelo maior msgId nas duas perspectivas');
}

// 3) mtime e msgId iguais, tamanho diferente: as duas perspectivas escolhem a
// mesma versão (desempate pela assinatura), sem importar qual delas foi
{
  const A = no(100, 150, 10);
  const B = no(200, 150, 10);
  let vencedor;
  convergencia('assinatura', A, B, (v) => {
    if (vencedor === undefined) vencedor = v.size;
    return v.size === vencedor;
  });
  assert.ok(vencedor === 100 || vencedor === 200, 'versão vencedora deve ser uma das duas');
  console.log(`OK: empate total resolvido pela assinatura (venceu size=${vencedor}, simétrico)`);
}

console.log('ALL OK');
