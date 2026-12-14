# Pokemon Fireline

Projeto separado do Romwebs. Cada jogador roda o próprio emulador no navegador
(canvas, via EmulatorJS, com o arquivo do jogo carregado localmente), o servidor
conecta todos, e cada um vê os outros jogadores no mapa — com personagem
menino/menina e nome sobre a cabeça. Embaixo do jogo fica o chat do servidor.
Amigos podem se chamar pra batalha (abre a cena de batalha pros dois, com os
personagens e os Pokémon lutando por turnos) e existe uma loja em outra parte
do site (`/loja.html`) pra vender itens e Pokémon entre jogadores.

## Como rodar

1. Suba o MySQL:
   ```
   docker compose up -d
   ```
   (cria o banco `pokemon_fireline` e aplica `database/schema.sql`)
2. Copie `.env.example` para `.env` e ajuste as senhas.
3. Instale e rode:
   ```
   npm install
   npm start
   ```
4. Abra http://localhost:9610 — crie conta, faça login e jogue.

Sem Docker: instale o MySQL 8, crie o banco/usuário do `.env` e rode
`database/schema.sql` manualmente.

## Estrutura

- `server.js` — Express + MySQL (cadastro/login/sessões, loja) e WebSocket
  (presença no mapa, chat, desafios e batalhas)
- `database/schema.sql` — tabelas: users, sessions, user_pokemon, user_items,
  shop_listings, chat_messages, battles
- `public/index.html` — tela de cadastro e login (com escolha menino/menina
  e Pokémon inicial)
- `public/jogo.html` + `public/jogo.js` — jogo no canvas, amigos sobre a tela,
  chat embaixo, cena de batalha
- `public/loja.html` — loja: anunciar/comprar itens e Pokémon

## Estado atual e próximos passos

- [x] Cadastro/login com sessões no MySQL
- [x] Presença: amigos no mesmo mapa aparecem com nome e personagem
- [x] Chat do servidor embaixo do jogo
- [x] Desafio de batalha + cena de batalha por turnos (vencedor ganha ₽500)
- [x] Loja de itens e Pokémon entre jogadores (transação no MySQL)
- [ ] Ler a posição real da RAM do jogo no EmulatorJS (hoje: setas do teclado
      como teste; endereços do Fire Red documentados em `public/jogo.js`)
- [ ] Sprites reais de menino/menina andando (hoje: personagem desenhado em CSS)
- [ ] Batalha usando o time real lido da RAM do save de cada jogador
- [ ] Publicar online (Render + MySQL hospedado) pros amigos acessarem

## Aviso

Projeto privado, para jogar entre amigos, cada um com seu próprio arquivo do
jogo. Não distribua ROMs nem cobre acesso usando o jogo da Nintendo.
