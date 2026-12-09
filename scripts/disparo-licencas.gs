/**
 * Filamenta: dispara o workflow "Licenças" do filamenta-app pela API do GitHub.
 *
 * Roda no Google Apps Script (script.google.com), na conta Google do atendimento, com um
 * gatilho de 30 em 30 minutos. O agendamento do próprio GitHub é só "melhor esforço": entre
 * 07 e 08/12/2026, de 16 horários previstos, só 2 viraram execução. Com este disparo, a
 * licença de quem assina sai em até uns 40 minutos. O agendamento do GitHub fica de reserva.
 *
 * Configuração (passo a passo no README do filamenta-app, "Disparo a cada 30 minutos"):
 *  - propriedade do script GITHUB_TOKEN: token fine-grained só do filamenta-app, com a
 *    permissão Actions (leitura e escrita). O token nunca fica neste arquivo;
 *  - gatilho baseado no tempo, a cada 30 minutos, chamando dispararLicencas.
 *
 * Se o disparo falhar (token vencido ou revogado, GitHub fora do ar), a execução termina com
 * erro e o Google avisa por e-mail. Nenhuma mensagem mostra o token.
 */

const REPOSITORIO = 'davirodriguesdasilva/filamenta-app';
const WORKFLOW = 'licenses.yml';
const RAMO = 'main';

/** O que costuma estar errado em cada recusa do GitHub. */
const DICAS = {
  401: 'o token venceu ou foi revogado. Gere outro e troque a propriedade GITHUB_TOKEN',
  403: 'o token não tem a permissão Actions (leitura e escrita)',
  404: 'o token não dá acesso ao repositório filamenta-app',
};

function dispararLicencas() {
  const token = String(PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN') || '').trim();
  if (token === '') {
    throw new Error('Falta a propriedade GITHUB_TOKEN (Configurações do projeto → Propriedades do script).');
  }
  const resposta = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + REPOSITORIO + '/actions/workflows/' + WORKFLOW + '/dispatches',
    {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + token,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      payload: JSON.stringify({ ref: RAMO }),
      muteHttpExceptions: true,
    },
  );
  const status = resposta.getResponseCode();
  if (status < 200 || status >= 300) {
    const dica = DICAS[status] ? ' Provável causa: ' + DICAS[status] + '.' : '';
    throw new Error('O GitHub recusou o disparo (HTTP ' + status + ': ' + motivo(resposta) + ').' + dica);
  }
  console.log('Workflow Licenças disparado (HTTP ' + status + ').');
}

/** Mensagem que o GitHub deu, curta e em uma linha. A resposta não traz o token. */
function motivo(resposta) {
  try {
    const corpo = JSON.parse(resposta.getContentText());
    const texto = corpo && typeof corpo.message === 'string' ? corpo.message : '';
    return texto.replace(/\s+/g, ' ').trim().slice(0, 200) || 'sem mensagem';
  } catch (erro) {
    return 'resposta sem JSON';
  }
}
