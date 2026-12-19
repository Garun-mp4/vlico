async original => {
  const strictEqual = (actual, expected, label) => {
    if (actual !== expected) throw Error(`${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  };
  const origin = new URL(original.url()).origin;
  const vendor = 'https://eva.bz';
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const sample = 'Тестовый адрес и контакт';
  const launches = [];

  for (const mobile of [false, true]) {
    const context = await original.context().browser().newContext({
      viewport: { width: mobile ? 390 : 1440, height: mobile ? 750 : 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    try {
      const page = await context.newPage();
      const entries = [];
      let analyticsLoads = 0;
      let requests = 0;
      let stream;
      let freshChat = false;
      let failure = 'accepted';
      let channelId;
      let clockOffset = 0;
      const makeMessage = (text, senderType) => ({
        id: String(entries.length + 1), text, senderType, conversationId, channelId,
        createdAt: new Date(Date.now() + clockOffset).toISOString(), attachments: [],
      });
      const emit = (text, senderType) => {
        const message = makeMessage(text, senderType);
        entries.push(message);
        stream.send(JSON.stringify({type: 'changes', conversationId, changes: [{type: 'message', message}]}));
      };
      await page.routeWebSocket('**/api/messenger/widget/stream', socket => {
        socket.onMessage(frame => {
          if (JSON.parse(frame).type !== 'authenticate') return;
          stream = socket;
          socket.send(JSON.stringify({type: 'ready', reset: true,
            conversationId: freshChat ? '' : conversationId, items: freshChat ? [] : entries}));
        });
      });
      await page.route('**/*', async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.href === 'https://mc.yandex.ru/metrika/tag.js') {
          analyticsLoads++;
          return route.fulfill({ contentType: 'application/javascript', body: `
            window.testMetrika = [];
            window.ym = (...args) => window.testMetrika.push(args);
          ` });
        }
        const path = url.pathname;
        if (url.origin === vendor && path === '/api/messenger/widget/message-actions') {
          if (failure === 'read-denied') return route.fulfill({ status: 403, json: { code: 403 } });
          return route.fulfill({ json: {code: 200} });
        }
        if (url.origin === vendor && path === '/api/messenger/send-message' && request.method() === 'POST') {
          requests++;
          strictEqual(url.searchParams.get('widgetChannelId'), channelId, 'channel');
          if (failure === 'forbidden') {
            strictEqual(url.searchParams.has('conversationId'), !freshChat, 'saved conversation only before restart');
            return route.fulfill({ status: mobile ? 200 : 403, json: { code: 403 } });
          }
          await new Promise(resolve => setTimeout(resolve, failure === 'unsafe' ? 12000 : 400));
          if (failure === 'rejected') return route.fulfill({ status: mobile ? 200 : 422, json: { code: 422 } });
          if (failure === 'offline') return route.abort('internetdisconnected');
          if (failure === 'unsafe') return route.fulfill({ status: 502, body: '' });
          return route.fulfill({ status: 200, body: 'ok', contentType: 'text/plain' });
        }
        if (request.method() !== 'GET') return route.abort();
        if (url.origin === vendor && path.startsWith('/api/messenger/channels/config/')) {
          channelId = path.split('/').pop();
          return route.fulfill({ json: { code: 200, data: { id: channelId, name: 'Артем', props: {} } } });
        }
        if (url.origin === vendor && path.startsWith('/widget/')) return route.continue();
        if (url.origin !== origin) return route.abort();
        if (request.isNavigationRequest() && path === '/') {
          const response = await route.fetch();
          const body = (await response.text()).replace(
            /(<script[^>]+id="site-config"[^>]*>)(.*?)(<\/script>)/s,
            (_, start, json, end) => start + JSON.stringify({
              ...JSON.parse(json), analytics_enabled: true, counter: 12345,
            }) + end,
          );
          return route.fulfill({ response, body });
        }
        return route.continue();
      });
      await page.goto(origin + '/', { waitUntil: 'domcontentloaded' });
      const essential = page.locator('[data-privacy-essential]');
      if (mobile) await essential.click();
      else await page.locator('[data-privacy-accept]').click();
      await page.clock.install();
      const launcher = page.locator('#chat-widget-container .chat-bar');
      await launcher.click();
      const chat = page.locator('.chat-window:visible');
      const input = chat.locator('.chat-compose .message-input');
      const send = chat.locator('.send-btn');
      const notice = chat.locator('.vlico-chat-delivery');
      const check = notice.getByRole('button', { name: 'Проверить доставку' });
      const state = async text => {
        await notice.getByRole('status').getByText(text, { exact: true }).waitFor({ timeout: 5000 });
      };
      const goals = async expected => {
        const actual = await page.evaluate(() => (window.testMetrika || []).filter(call => call[1] === 'reachGoal'));
        strictEqual(JSON.stringify(actual), JSON.stringify(expected.map(goal => [12345, 'reachGoal', goal])), 'goal names and arguments');
      };
      const opened = 'eva_chat_open';
      const first = 'eva_chat_first_message';
      if (!mobile) await page.waitForFunction(() => window.testMetrika?.some(call => call[2] === 'eva_chat_open'));
      await goals(mobile ? [] : [opened]);

      await input.fill(sample);
      await send.dblclick();
      await state('Отправляем сообщение…');
      await state('Сообщение принято. Ждём ответ…');
      await goals(mobile ? [] : [opened, first]);
      strictEqual(requests, 1, 'double click');
      await page.clock.fastForward(25000);
      clockOffset += 25000;
      await state('Сообщение принято. Ответ пока не пришёл.');
      strictEqual(await input.isEditable(), true, 'waiting for an answer does not block composing');
      emit(sample, 'user');
      emit('Ответ для проверки', 'assistant');
      await notice.waitFor({ state: 'hidden' });

      failure = 'rejected';
      await input.fill('После явного отказа');
      await input.press('Enter');
      await state('Не удалось отправить сообщение. Попробуйте ещё раз.');
      strictEqual(await input.inputValue(), 'После явного отказа', 'rejected draft');
      failure = 'accepted';
      await send.click();
      await state('Сообщение принято. Ждём ответ…');
      strictEqual(requests, 3, 'manual retry after rejection');
      emit('После явного отказа', 'user');
      emit('Ответ на повтор', 'assistant');
      await notice.waitFor({ state: 'hidden' });

      failure = mobile ? 'offline' : 'unsafe';
      await input.fill(sample);
      await send.click();
      await state('Отправляем сообщение…');
      await notice.getByText('Не удалось подтвердить доставку. Проверьте переписку перед повтором.', { exact: true }).waitFor({ timeout: 15000 });
      strictEqual(await input.inputValue(), sample, 'uncertain draft');
      const fits = await chat.evaluate(element => element.scrollWidth <= element.clientWidth + 1);
      strictEqual(fits, true, 'status at available width');
      await check.click();
      await state('Доставка пока не подтверждена. Если нужен ответ, оставьте заявку через форму.');
      await send.click();
      await state('Доставка пока не подтверждена. Если нужен ответ, оставьте заявку через форму.');
      strictEqual(requests, 4, 'no duplicate POST while delivery is unknown');
      strictEqual(entries.length, 4, 'no extra message on delivery checks');

      await chat.getByRole('button', { name: 'Закрыть чат' }).click();
      await launcher.click();
      await state('Доставка пока не подтверждена. Если нужен ответ, оставьте заявку через форму.');
      strictEqual(await input.inputValue(), sample, 'draft survives closing and reopening the chat');
      emit(sample, 'user');
      await state('Сообщение принято.');
      strictEqual(requests, 4, 'history confirms the original POST without resending');

      failure = 'accepted';
      await input.fill('Следующий вопрос');
      await send.click();
      await state('Сообщение принято. Ждём ответ…');
      strictEqual(requests, 5, 'continue the conversation after reconnect');
      await goals(mobile ? [] : [opened, first, opened]);
      strictEqual(analyticsLoads, mobile ? 0 : 1, 'analytics consent gates loading');
      if (!mobile) {
        await chat.getByRole('button', { name: 'Закрыть чат' }).click();
        await page.locator('footer [data-privacy-open]').click();
        await essential.click();
        await launcher.click();
        await input.waitFor({ state: 'visible' });
        await page.clock.fastForward(350);
        await goals([opened, first, opened]);
        strictEqual(await page.evaluate(() => window.testMetrika.filter(call => call[1] === 'destruct').length), 1, 'revocation stops the counter');
      }
      // Reopen a saved chat. Desktop fails on a read receipt, mobile on a manual send.
      entries.push(makeMessage('Последний ответ', 'assistant'));
      failure = mobile ? 'forbidden' : 'read-denied';
      await page.reload({waitUntil: 'domcontentloaded'});
      await launcher.click();
      await input.waitFor({state: 'visible'});
      const restart = notice.getByRole('button', {name: 'Начать новый чат'});
      if (mobile) {
        await input.fill('Неотправленный вопрос');
        await send.click();
      }
      await restart.waitFor({state: 'visible'});
      strictEqual(await chat.locator('.message').count() > 0, true, 'history retained until visitor opts in');
      const draft = 'Исправленный вопрос';
      await input.fill(draft);
      const beforeReset = requests;
      freshChat = true;
      await restart.dblclick();
      // The old panel must not be left in the launcher behind the mobile chat.
      await page.getByText('Последний ответ', {exact: true}).first().waitFor({state: 'detached'});
      await state('Новый чат открыт. Отправьте сообщение, когда будете готовы.');
      await chat.locator('.message').first().waitFor({state: 'detached'});
      strictEqual(await input.inputValue(), draft, 'latest draft survives restart');
      strictEqual(requests, beforeReset, 'restart must not replay a rejected message');
      failure = 'forbidden';
      await send.click();
      await state('Чат временно недоступен. Можно оставить заявку через форму.');
      strictEqual(await restart.isVisible(), false, 'no reset loop for a new conversation');
      strictEqual(requests, beforeReset + 1, 'one manual send');
      launches.push({ mobile, requests, analyticsLoads });
    } finally {
      await Promise.all(context.pages().map(page => page.unrouteAll({behavior: 'wait'})));
      await context.close();
    }
  }
  return launches;
}
