# Filamenta

Gestão para fazendas de impressão 3D: custo real e lucro por peça em cada canal de venda, carretéis, fila de impressão, estoque e pedidos. App para Windows, com os dados guardados no computador de quem usa.

**Baixar:** <https://davirodriguesdasilva.github.io/filamenta-app/> (ou direto em [Releases](https://github.com/davirodriguesdasilva/filamenta-app/releases/latest)).

Este repositório é a parte pública do projeto. O código do app fica em outro repositório, privado.

| Pasta | O que é |
| --- | --- |
| `site/` | Página de download e calculadora gratuita de preço. Publicada no GitHub Pages. |
| `licenses/` | Um arquivo `<hash>.json` por assinante e o `revoked.json`. Publicada em `/licenses/`, é o que o app consulta. |
| `license-cli/` | Ferramenta de linha de comando que emite, confere, publica, revoga, vincula e sincroniza licenças. |
| `config/` | Cópia da configuração pública do app (planos, IDs dos planos no Mercado Pago, chave **pública** das licenças), a lista de afiliados e os vínculos de e-mail feitos pelo atendimento, só em hashes. |
| `.github/workflows/` | `licenses.yml` (sincronização das licenças), `pages.yml` (publicação), `release-published.yml` (publica o site de novo quando uma versão do app sai ou é editada) e `ci.yml` (testes). |
| `scripts/` | `disparo-licencas.gs`, que inicia a sincronização a cada 30 minutos pelo Google Apps Script; `latest-release.mjs`, que grava no site os dados da versão mais recente do app; e `serve-site.mjs`, para ver o site no computador. |
| Releases | Instaladores e arquivos de atualização automática, publicados pelo repositório do app. |

## Como as licenças funcionam

Não existe servidor. Cada licença é um token assinado com Ed25519:

```
token = base64url(payload JSON) + "." + base64url(assinatura)
```

O arquivo de cada cliente se chama `sha256(e-mail + ":" + sal público).json`. O e-mail entra em minúsculas e, no Gmail, sem os pontos e sem o `+etiqueta`, que o Gmail ignora. O payload leva esse mesmo hash, o plano (`pro` ou `farm`), a validade, o fim do período pago (nas licenças de assinatura) e um identificador.

O app traz embutida a chave **pública** e só aceita a licença cujo hash é o do e-mail da conta Google conectada, ou o de um e-mail de pagamento que a pessoa confirmou entrando com a conta Google dele. Uma chave colada à mão passa pela mesma conferência: a licença de um cliente não serve na conta de outro.

A licença de assinatura é curta de propósito: vale no máximo 35 dias e é reemitida enquanto houver período pago. Assim, um pagamento devolvido deixa de valer em poucas semanas mesmo num computador que nunca mais se conecte. Em troca, o app de quem assina precisa de internet com frequência: os termos pedem uma vez por semana.

**Nenhum e-mail fica público.** O payload é só base64, e qualquer pessoa pode ler os arquivos deste repositório; por isso nem o nome do arquivo nem o token levam o e-mail. O hash dificulta, mas não impede, que alguém teste se um e-mail específico é cliente; isso é um limite assumido do projeto.

A chave **privada** nunca entra em repositório nenhum. Ela existe em dois lugares: nos _Secrets_ deste repositório (`LICENSE_PRIVATE_KEY`) e no cofre de senhas do dono.

## Preparação (uma vez só, feita pelo dono)

Pré-requisitos: [Node.js](https://nodejs.org) 22 ou mais novo e o [GitHub CLI](https://cli.github.com) autenticado (`gh auth login`).

### 1. Compilar a ferramenta

```powershell
cd license-cli
npm ci
npm run build
```

### 2. Gerar o par de chaves

> As chaves deste repositório já foram geradas, em 07/12/2026. Repita este passo só para trocá-las.

```powershell
node dist/cli.js keygen --github-secret davirodriguesdasilva/filamenta-app --private-out "$env:USERPROFILE\filamenta-chave-privada.txt"
```

O comando:

- grava a chave privada direto no _Secret_ `LICENSE_PRIVATE_KEY`, sem mostrá-la na tela;
- grava uma cópia no arquivo indicado, **fora do repositório**: copie o conteúdo para o seu cofre de senhas e apague o arquivo;
- mostra a chave **pública**.

Cole a chave pública em `licensePublicKey`, no `config/app.json` do repositório do app, rode `npm run sync:public` lá e faça commit nos dois repositórios. A partir da versão seguinte do app, as licenças passam a ser aceitas.

Para confirmar que a chave do seu cofre forma par com a pública, sem mostrar nenhuma das duas, copie a chave privada do cofre e rode:

```powershell
$env:LICENSE_PRIVATE_KEY = Get-Clipboard -Raw
node dist/cli.js check-key
```

Ler da área de transferência evita que a chave fique gravada no histórico do PowerShell. O workflow **Licenças** faz a mesma conferência com o _Secret_ em toda execução.

Se a chave privada vazar ou se perder, é preciso gerar outro par e publicar uma versão nova do app: licenças assinadas com a chave antiga deixam de valer nessa versão.

### 3. Gravar o token de acesso do Mercado Pago

```powershell
gh secret set MP_ACCESS_TOKEN --repo davirodriguesdasilva/filamenta-app
```

O `gh` pede o valor na hora. Não cole o token em chat, e-mail ou arquivo do repositório.

### 4. Criar os planos de assinatura no Mercado Pago

Os quatro planos (Pro mensal, Pro anual, Farm mensal e Farm anual) saem do workflow **Licenças**:

1. Em _Actions → Licenças → Run workflow_, marque **Simular** e **Criar os planos padrão**. A execução só consulta o Mercado Pago e mostra o que seria criado.
2. Rode de novo marcando só **Criar os planos padrão**. Cada plano usa o preço de `config/plans.json` e cobra no dia da assinatura. Ele não tem período grátis, porque o teste é dado pelo app. Depois de assinar, o cliente volta para `obrigado.html`, no site.
3. Rodar de novo não duplica. Um plano ativo com a mesma referência externa é reaproveitado. A referência segue o formato `filamenta:<plano>:<ciclo>:<preço em centavos>`.
   Depois das primeiras vendas, não troque o ID de um plano em `config/plans.json`. O sync só reconhece as assinaturas dos planos que estão lá, e quem já assina continua no plano antigo.
4. O resumo da execução traz os IDs e os links no formato do `checkout` de cada plano:

   ```json
   "checkout": {
     "monthly": { "url": "https://www.mercadopago.com.br/subscriptions/checkout?preapproval_plan_id=…", "mpPlanId": "…" },
     "yearly":  { "url": "…", "mpPlanId": "…" }
   }
   ```

   Copie para `config/plans.json` do repositório do app, rode `npm run sync:public` e faça commit nos dois.

Os planos também podem ser criados à mão no painel do Mercado Pago, com os mesmos valores, sem período grátis e sem cobrança proporcional.

**Meios de pagamento.** Os planos aceitam só cartão de crédito e saldo do Mercado Pago, como dizem os termos de uso. Os criados pelo `license-cli` (os padrão e os de afiliados) já nascem assim. Para conferir os que já existem e limitar os que aceitam mais (boleto ou Pix, por exemplo):

1. Em _Actions → Licenças → Run workflow_, marque **Simular** e **Limitar os meios de pagamento**. O resumo da execução mostra o que cada plano aceita hoje.
2. Rode de novo marcando só **Limitar os meios de pagamento**. Os planos que já estão certos não mudam, e cada plano mudado é consultado de novo para confirmar.
3. Abra o link de assinatura de um plano e clique em **Escolher meio de pagamento**: boleto não deve aparecer.

Plano criado ou mudado à mão no painel precisa passar por esses passos também.

### 5. Validar a sincronização antes de confiar nela

A integração foi escrita a partir da documentação pública do Mercado Pago e testada com respostas simuladas. Em 08/12/2026, a busca de planos e de assinaturas rodou na API real (`sync --dry-run` pelo workflow), mas ainda sem nenhuma assinatura: os pontos da tabela abaixo, inclusive a leitura das cobranças e dos pagamentos, da qual a licença depende, só se confirmam com a primeira. Acompanhe a primeira assinatura pelo resumo da execução, como descrito em [O que olhar em cada execução](#o-que-olhar-em-cada-execução). Para confirmar antes da primeira venda, use credenciais de teste:

```powershell
# Copie a chave privada do cofre e rode:
$env:LICENSE_PRIVATE_KEY = Get-Clipboard -Raw
# Copie o token de TESTE do Mercado Pago e rode:
$env:MP_ACCESS_TOKEN = Get-Clipboard -Raw
node dist/cli.js sync --dry-run
```

O `--dry-run` consulta tudo e não grava nada. Com uma assinatura de teste autorizada e já cobrada, o resultado esperado é `assinaturas ativas: 1`, `licenças novas: 1` e `lidas pelo resumo: 0`. Pontos que a documentação não deixa claros e que este teste confirma:

| Ponto | O que o código assume | Sintoma se estiver errado |
| --- | --- | --- |
| Status da assinatura ativa | `authorized`. Só entra na contagem: o que libera a licença é o pagamento | `assinaturas ativas: 0` mesmo com assinante |
| Paginação da busca | `offset` e `limit`, lendo `paging.total` | Só a primeira página é lida (o código para sem repetir nem entrar em laço) |
| Cobranças da assinatura | `/authorized_payments/search?preapproval_id=…` devolve as cobranças com `payment.id`, e `/v1/payments/{id}` traz `status` e `date_approved` | `lidas pelo resumo` maior que zero, ou `sem pagamento aprovado` com cliente que pagou |
| Situação do pagamento | `approved` ou `in_mediation` é pago; `refunded` ou `charged_back` é devolvido | Cliente que pagou fica sem licença, ou um estorno não revoga |
| E-mail do pagador | `payer_email` na busca; se não vier, o pagador do pagamento; por último, o detalhe da assinatura | `pagas sem e-mail` maior que zero |

Se algo não bater, o ajuste fica todo em `license-cli/src/mercadopago.ts`.

### 6. Ligar o GitHub Pages

Em _Settings → Pages_, escolha **GitHub Actions** como origem. O `pages.yml` publica `site/` na raiz e `licenses/` em `/licenses/`.

## Botão de download

O botão da página inicial precisa saber qual é a versão mais recente do app. A página procura em dois lugares ao mesmo tempo:

- **`data/release.json`, no próprio site.** O workflow **Site** grava esse arquivo a cada publicação (`scripts/latest-release.mjs`), com a versão, o nome, o tamanho e o endereço do instalador. Responde sempre.
- **A API pública do GitHub.** Diz o que vale naquele instante, mas só aceita 60 consultas por hora de cada endereço IP, e muita rede divide um endereço entre os clientes: nelas, a consulta é recusada.

Quando a API responde, vale o que ela diz. Sem ela, vale o arquivo. Sem nenhum dos dois, o botão leva para a página da versão mais recente no GitHub, e a pessoa precisa achar o instalador lá. Pré-lançamentos (versões beta) nunca aparecem no botão.

O arquivo acompanha as versões sozinho: quando uma versão é publicada, editada ou apagada em Releases, o workflow **Versão publicada** inicia o **Site** de novo. Esse disparo pelo evento de release foi visto em 09 e 10/12/2026, nas publicações da `v0.1.1`, da `v0.1.2-beta.1` e da `v0.1.2`: nas duas versões finais, o site passou a entregar a versão nova cerca de um minuto depois; no pré-lançamento, manteve a versão anterior, como deve. A edição e a exclusão de uma versão ainda não foram vistas. Para refazer à mão, rode _Actions → Site → Run workflow_. O passo que grava o arquivo nunca segura a publicação, porque as licenças saem pelo mesmo workflow: se a API não responder ali, ele repete a cópia que já está no ar e deixa um aviso amarelo na execução.

## Rotina automática

O workflow **Licenças** é iniciado a cada 30 minutos pelo script [`scripts/disparo-licencas.gs`](scripts/disparo-licencas.gs), no Google Apps Script ([configuração abaixo](#disparo-a-cada-30-minutos)). O agendamento do próprio GitHub, a cada 2 horas, fica de reserva: ele é só "melhor esforço", e em 07 e 08/12/2026 só 2 de 16 horários viraram execução. O workflow também pode ser iniciado à mão (_Actions → Licenças → Run workflow_, com a opção de simular). A cada execução, ele confere se `LICENSE_PRIVATE_KEY` forma par com a chave pública do app (`check-key`) e, em seguida, o `sync`:

1. consulta as assinaturas de cada plano no Mercado Pago, percorrendo todas as páginas, e lê as cobranças de cada uma;
2. fica com o pagamento **aprovado** mais recente: o período pago vai da aprovação até um mês (ou um ano) depois. O status da assinatura não decide nada: sem pagamento aprovado não há licença, e quem cancelou ou pausou continua com o período que pagou;
3. emite o token com validade = fim do período pago + 3 dias, nunca mais que 35 dias à frente, e reemite quando faltam menos de 28. No plano anual, isso dá um token novo por semana;
4. se um pagamento foi devolvido ou contestado e o período dele ainda estaria correndo, revoga a licença publicada e apaga o arquivo, ou emite outra para o plano que continuar pago;
5. grava ou apaga `licenses/<hash>.json` só quando algo mudou, faz commit e publica no Pages;
6. publica em `licenses/affiliates.json` a lista assinada dos códigos de afiliados ativos, quando ela muda.

Regras que o código garante e os testes cobrem:

- **Idempotente:** rodar duas vezes seguidas não gera commit novo.
- **Falha segura:** tudo é consultado antes de gravar. Qualquer erro do Mercado Pago encerra a execução com falha visível no Actions e nenhum arquivo é alterado.
- **Chave conferida:** uma chave privada que não forme par com a chave pública do app faz a execução falhar antes de consultar ou assinar qualquer coisa. O mesmo vale para `issue` e `publish`.
- **Sem dados sensíveis no log:** a saída só tem contagens. E-mails, tokens e chaves nunca são impressos.
- Assinatura cancelada ou pausada deixa de ser renovada: a licença vence sozinha no fim do período pago.
- **Revogação automática só com prova:** precisa de um pagamento devolvido ou contestado e só atinge licença de assinatura ainda válida. Cortesia, licença vencida e licença revogada à mão não são tocadas.
- Licença revogada à mão não é reemitida: o arquivo continua publicado e bloqueia novas emissões para aquele e-mail, até você publicar outra com `publish`.
- Cortesia emitida à mão é mantida enquanto cobrir mais do que a assinatura do mesmo e-mail.
- Vínculo de `config/links.json` é seguido: a licença sai no hash da conta vinculada, nunca no do e-mail de pagamento.

Sem `LICENSE_PRIVATE_KEY`, o workflow termina com um aviso e não faz nada. Com ela e sem `MP_ACCESS_TOKEN`, só confere a chave e avisa que nada foi sincronizado.

### O que olhar em cada execução

O passo _Sincronizar com o Mercado Pago_ mostra só contagens, que também vão para o resumo da execução:

| Linha | Significado |
| --- | --- |
| `assinaturas ativas` | Assinaturas com status autorizado no Mercado Pago. |
| `sem pagamento aprovado` | Das ativas, as que não têm pagamento aprovado com período em aberto: cobrança que ainda não saiu (a primeira leva até uma hora), recusada ou devolvida. Não recebem licença. |
| `licenças novas`, `renovadas` e `sem mudança` | O que foi gravado, ou mantido, nesta execução. |
| `revogadas (estorno/vínculo)` | Licenças encerradas sozinhas, por pagamento devolvido ou por vínculo de e-mail. |
| `pagas sem e-mail` | Pagamento aprovado, mas o Mercado Pago não informou o e-mail de quem pagou: a licença não sai. |
| `bloqueadas por revogação` | Clientes com pagamento em dia cuja licença publicada foi revogada à mão. |
| `lidas pelo resumo` | Assinaturas em que a lista de cobranças não trouxe o pagamento e valeu o resumo da própria assinatura. |

Três situações deixam um aviso amarelo na execução:

- **Zero assinaturas ativas:** pode ser verdade ou sinal de que a API mudou.
- **`pagas sem e-mail` maior que zero:** alguém pagou e ficou sem licença. Ache o e-mail do comprador no painel do Mercado Pago e publique a licença à mão (`publish`, em [Operações manuais](#operações-manuais)) até a causa ser corrigida em `license-cli/src/mercadopago.ts`.
- **`lidas pelo resumo` maior que zero:** a licença saiu, mas pela rede de segurança, que não enxerga estornos: se você devolver o dinheiro de uma dessas assinaturas, encerre a licença com `revoke --email`. É sinal de que a leitura das cobranças não funciona como o código assume: confira `recentPayments` em `license-cli/src/mercadopago.ts`.

Cada execução faz cerca de duas consultas ao Mercado Pago por assinatura ativa. Com algumas centenas de assinantes, isso cabe com folga nos 15 minutos do workflow. Bem acima disso, vale guardar o resultado entre execuções.

O GitHub desliga workflows agendados de repositórios públicos depois de 60 dias sem atividade. O último passo do workflow reativa o próprio agendamento pela API a cada execução. Esse passo ainda não foi observado em um período longo sem commits: se um dia o agendamento aparecer desligado em _Actions_, basta clicar em _Enable workflow_.

### Disparo a cada 30 minutos

O agendamento do GitHub atrasa e descarta execuções sem aviso ([documentação](https://docs.github.com/pt/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)). Para a licença de quem assina sair em até uns 40 minutos, um script no Google Apps Script chama a API do GitHub a cada 30 minutos e inicia o workflow. Configuração, feita uma vez pelo dono:

1. **Token.** Abra [este link](https://github.com/settings/personal-access-tokens/new?name=Filamenta%20disparo%20das%20licen%C3%A7as&description=Inicia%20o%20workflow%20Licen%C3%A7as%20de%20filamenta-app%20a%20cada%2030%20minutos%2C%20pelo%20Google%20Apps%20Script&target_name=davirodriguesdasilva&expires_in=366&actions=write). Ele já preenche nome, descrição e a permissão _Actions: Read and write_, e pede validade de um ano. **Confira o campo _Expiration_ antes de gerar:** o token criado por este passo a passo em 09/12/2026 saiu com 30 dias de validade, e não com um ano. Trinta dias é o padrão do GitHub quando o link não informa a validade ([documentação](https://docs.github.com/pt/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)); o motivo da diferença não foi apurado. Em **Repository access**, escolha **Only select repositories** e marque só `filamenta-app`; essa parte o link não preenche. Gere o token e copie, sem colar em chat nem em arquivo.
2. **Projeto.** Na conta Google do atendimento, abra <https://script.google.com> e clique em **Novo projeto**. Dê o nome "Filamenta - disparo das licenças", troque todo o conteúdo de `Código.gs` pelo de [`scripts/disparo-licencas.gs`](scripts/disparo-licencas.gs) e salve.
3. **Token no projeto.** Em **Configurações do projeto** (engrenagem), na parte **Propriedades do script**, adicione a propriedade `GITHUB_TOKEN` com o token e salve.
4. **Primeira execução.** No editor, escolha a função `dispararLicencas` e clique em **Executar**. O Google pede autorização: **Revisar permissões**, escolha a conta, clique em **Avançado** e em **Acessar Filamenta - disparo das licenças (não seguro)**. O aviso aparece porque o script é seu e não passou pela verificação do Google. A única permissão pedida é conectar a um serviço externo, a API do GitHub. O registro de execução deve mostrar "Workflow Licenças disparado (HTTP 204)", e uma execução nova aparece em _Actions → Licenças_.
5. **Gatilho.** Em **Acionadores** (relógio), clique em **Adicionar acionador**. Escolha a função `dispararLicencas`, a implantação **Teste** (é a versão salva do código, a que deve rodar) e a origem do evento **Baseado no tempo**. No tipo de acionador, escolha **Contador de minutos** e, no intervalo, **A cada 30 minutos**. Em **Configurações de notificação de falha**, troque _Receber notificações a cada dia_ pela opção **imediatamente**: assim, o aviso de uma falha chega logo, e não num resumo no dia seguinte. Salve. O primeiro disparo automático acontece em até uns 30 minutos e aparece em **Execuções**, no menu do Apps Script, e em _Actions → Licenças_.

O token só tem a permissão _Actions_ no `filamenta-app`. Ele consegue iniciar e cancelar workflows deste repositório, inclusive com as opções de planos e de afiliados, mas não lê os Secrets nem muda o código. Ele tem validade: a data aparece na [página de tokens do GitHub](https://github.com/settings/personal-access-tokens). Antes dela, gere outro pelo mesmo link e troque a propriedade. Com o token vencido, o disparo para e o workflow volta a depender só do agendamento do GitHub: a licença de quem assina demora mais para sair, até a troca. O app, o site e as licenças já publicadas não dependem desse token. Se o disparo falhar (token vencido ou revogado, GitHub fora do ar), o Google avisa por e-mail. Se suspeitar de vazamento, revogue o token nessa mesma página.

## Afiliados

Cada afiliado tem um código e planos próprios no Mercado Pago, cópias dos planos padrão com o mesmo preço. Pelo workflow **Licenças** (_Run workflow_):

- **Cadastrar afiliado:** cria os planos do código no Mercado Pago e grava `config/affiliates.json`;
- **Encerrar afiliado:** o código sai da lista a partir de hoje. As assinaturas já feitas continuam liberando licenças.

O `sync` da mesma execução publica a lista assinada, que o app confere antes de aceitar um código. Este repositório é público: `config/affiliates.json` e os logs só têm códigos, datas e links de planos, nunca dados pessoais de afiliados. O relatório de comissões (`commissions`) mostra as vendas de cada afiliado e por isso roda só no repositório privado.

Pela linha de comando, dentro de `license-cli/`, com `MP_ACCESS_TOKEN` no ambiente:

```powershell
node dist/cli.js affiliate-add --code JOAO3D
node dist/cli.js affiliate-end --code JOAO3D
```

## Atendimento: pagamento com e-mail que não é conta Google

Quando o e-mail do pagamento é uma conta Google, o app resolve sozinho: a pessoa abre _Planos → Paguei com outro e-mail_ e entra com essa conta, só para confirmar que o e-mail é dela. Quando não é (um Hotmail, por exemplo), o vínculo é feito pelo atendimento:

1. O cliente escreve para o e-mail de atendimento **a partir do e-mail usado no pagamento** e informa a conta Google que usa no app.
2. Confira no painel do Mercado Pago que existe assinatura paga com aquele e-mail.
3. **Responda para o e-mail do pagamento** pedindo a confirmação e só siga depois que ela chegar. O remetente de uma mensagem pode ser forjado; a resposta a uma mensagem sua, não.
4. No seu computador, dentro de `license-cli/`, depois de `npm run build`:

   ```powershell
   node dist/cli.js link --payer-email pagador@example.com --account-email conta@gmail.com
   ```

5. Faça commit e push de `config/links.json` (e de `licenses/`, se o comando avisar que revogou uma licença). A licença da conta sai na execução seguinte do workflow.

O comando não usa segredo nenhum e grava só os dois hashes: nenhum e-mail vai para o repositório, e na tela eles aparecem mascarados. Cada e-mail de pagamento aponta para uma conta só. Trocar a conta de um vínculo, ou desfazê-lo com `link --payer-email pagador@example.com --remove`, revoga na hora a licença da conta antiga.

## Operações manuais

Todos os comandos rodam dentro de `license-cli/`, depois de `npm run build`. Os que assinam licenças leem a chave de `LICENSE_PRIVATE_KEY` (variável de ambiente), nunca de argumento.

```powershell
# Cortesia ou testador: emite e já grava o arquivo em licenses/
node dist/cli.js publish --email cliente@example.com --plan pro --days 30 --source cortesia

# Só emitir o token, sem publicar
node dist/cli.js issue --email cliente@example.com --plan farm --days 365

# Conferir um token (com --email, confere também se ele é desse cliente)
node dist/cli.js verify <token> --email cliente@example.com

# Ver as licenças publicadas: plano, origem, datas e situação de cada uma
node dist/cli.js list

# Só a licença de um cliente
node dist/cli.js list --email cliente@example.com

# Fraude ou descumprimento dos termos: revogar a licença publicada para o e-mail
# (ou pelo identificador que aparece no verify, com --license-id <id>)
node dist/cli.js revoke --email cliente@example.com

# Conferir se a chave do ambiente forma par com a chave pública do app
node dist/cli.js check-key
```

Depois de `publish`, `revoke` ou `link`, faça commit e push: o Pages publica em seguida e o app enxerga a mudança na próxima consulta.

O `list` lê a pasta `licenses/` deste computador e confere cada arquivo como o app confere, sem usar segredo nenhum. Rode `git pull` antes: as licenças de assinatura são gravadas pela sincronização, no GitHub, e numa pasta atrasada elas faltam ou aparecem vencidas. Para cada licença, mostra o plano, a origem (`assinatura` nas do Mercado Pago; nas emitidas à mão, o que foi passado em `--source`), as datas e a situação: válida, vencida, revogada ou inválida, que é o arquivo que o app nunca aceitaria. Nas de assinatura, o que interessa é o "pago até": o token é curto e a sincronização o renova. A lista não diz de quem é cada licença, porque os arquivos só trazem o hash do e-mail: para as cortesias, guarde fora do repositório uma anotação com nome, e-mail, plano e vencimento. Com `--email`, mostra só a licença daquele e-mail. Quem está pagando aparece no painel do Mercado Pago.

Estorno e contestação não precisam de `revoke`: a sincronização vê o pagamento devolvido e encerra a licença sozinha. A revogação à mão é definitiva para aquele e-mail. Para devolver o acesso depois, publique uma licença nova com `publish`.

## Desenvolvimento

```powershell
cd license-cli
npm ci
npm test              # testes com Mercado Pago simulado
npm run test:coverage # cobertura (mínimo de 90% nas linhas)
```

Para ver o site como ele é publicado:

```powershell
node scripts/serve-site.mjs
```

O arquivo de versão do [botão de download](#botão-de-download) não fica no repositório. Sem ele, a página do seu computador usa só a API do GitHub. Para ver o botão como no site publicado, grave o arquivo antes (o Git o ignora). Sem token, a consulta do script também conta no limite da API: se ela recusar, ele avisa e não grava nada.

```powershell
$env:GITHUB_REPOSITORY = "davirodriguesdasilva/filamenta-app"
node scripts/latest-release.mjs site/data/release.json
```

Arquivos gerados a partir do repositório do app (não edite aqui): `config/app.json`, `config/plans.json`, `license-cli/src/vendor/license-format.ts`, `site/data/site.json`, `site/assets/cost-engine.js` e `site/assets/icone.svg`. A calculadora do site usa o mesmo motor de custo do app.

O Mercado Pago fica atrás da interface `PaymentProvider` (`license-cli/src/provider.ts`): trocar de provedor é escrever outra classe que a implemente.
