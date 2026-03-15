#!/usr/bin/env node

require('dotenv').config();
const { Command } = require('commander');
const chalk = require('chalk');
const ora = require('ora');
const path = require('path');

const { AutoCrawler } = require('./crawler/auto-crawler');
const { TrafficClassifier } = require('./analyzer/classifier');
const { getSameOriginChunkUrls, extractFromChunkUrls } = require('./analyzer/js-extractor');
const { AIAnalyzer } = require('./analyzer/ai-analyzer');
const { ReportGenerator } = require('./reporter/generator');

const program = new Command();

program
  .name('api-reverse-engineer')
  .description('Automated website API & WebSocket reverse engineering tool')
  .version('2.0.0')
  .requiredOption('-u, --url <url>', 'Target website URL')
  .option('-d, --depth <number>', 'Crawl depth (BFS link following)', '2')
  .option('-t, --duration <minutes>', 'Maximum crawl duration in minutes', '3')
  .option('-o, --output <dir>', 'Output directory for reports', './output')
  .option('--ai-provider <provider>', 'AI provider: openai or claude', 'openai')
  .option('--no-ai', 'Skip AI analysis, only capture and classify')
  .option('--headless', 'Run browser in headless mode')
  .option('--cookie <string>', 'Cookie string for authenticated access')
  .option('--no-js-extract', 'Skip extracting API/WS URLs from _next/static/chunks/*.js')
  .option('--min-page-time <seconds>', 'Minimum seconds per page for interactions', '20')
  .option('--interaction-rounds <number>', 'Click/hover rounds per page', '3')
  .option('--user-data-dir <path>', 'Chrome user data dir (with wallet extension); uses system Chrome, forces non-headless')
  .action(run);

async function run(opts) {
  const startTime = Date.now();

  console.log('');
  console.log(chalk.bold.cyan('  API Reverse Engineer v2.0'));
  console.log(chalk.gray('  Automated API & WebSocket discovery + AI analysis'));
  console.log('');
  console.log(chalk.white(`  Target:   ${chalk.bold(opts.url)}`));
  console.log(chalk.white(`  Depth:    ${opts.depth}`));
  console.log(chalk.white(`  Duration: ${opts.duration} min`));
  console.log(chalk.white(`  AI:       ${opts.ai ? opts.aiProvider : 'disabled'}`));
  console.log(chalk.white(`  Output:   ${opts.output}`));
  console.log(chalk.white(`  JS extract: ${opts.jsExtract ? 'on' : 'off'}`));
  if (opts.userDataDir) {
    console.log(chalk.cyan(`  Browser: Chrome (profile: ${opts.userDataDir})`));
  }
  console.log('');

  // --- Phase 1: Crawl ---
  const spinner = ora({ text: 'Launching browser...', color: 'cyan' }).start();

  const crawler = new AutoCrawler(opts.url, {
    depth: parseInt(opts.depth, 10),
    durationMs: parseFloat(opts.duration) * 60 * 1000,
    minPageTimeMs: parseInt(opts.minPageTime, 10) * 1000,
    interactionRounds: parseInt(opts.interactionRounds, 10) || 3,
    headless: !!opts.headless,
    cookie: opts.cookie || null,
    userDataDir: opts.userDataDir || null,
  });

  crawler.onProgress((msg) => {
    spinner.text = msg;
  });

  try {
    await crawler.launch();
    spinner.text = 'Crawling website and capturing traffic...';

    const rawResults = await crawler.crawl();
    const siteTitle = crawler.getSiteTitle();
    const visitedPages = crawler.getVisitedPages();

    await crawler.close();

    const crawlDuration = ((Date.now() - startTime) / 1000).toFixed(1);
    spinner.succeed(
      `Crawl complete: ${rawResults.http.length} HTTP requests, ${rawResults.websockets.length} WebSocket connections (${crawlDuration}s)`
    );

    if (rawResults.http.length === 0 && rawResults.websockets.length === 0) {
      console.log(chalk.yellow('\n  No API traffic captured. The site may require manual interaction or authentication.'));
      console.log(chalk.yellow('  Try: --cookie "session=..." or increase --duration\n'));
      return;
    }

    // --- Phase 2: Classify ---
    const classifySpinner = ora({ text: 'Classifying traffic...', color: 'yellow' }).start();

    const classifier = new TrafficClassifier();
    const classified = classifier.classify(rawResults);

    classifySpinner.succeed(
      `Classified: ${classified.summary.uniqueRestEndpoints} REST, ` +
      `${classified.summary.uniqueGraphQLEndpoints} GraphQL, ` +
      `${classified.summary.uniqueSSEEndpoints} SSE, ` +
      `${classified.summary.uniqueWsEndpoints} WebSocket`
    );

    // --- Phase 2.5: Extract APIs from chunk JS (optional) ---
    let inferredFromJs = [];
    if (opts.jsExtract) {
      try {
        const baseOrigin = new URL(opts.url).origin;
        const chunkUrls = getSameOriginChunkUrls(rawResults.http, baseOrigin);
        if (chunkUrls.length > 0) {
          const jsSpinner = ora({
            text: `Extracting API/WS URLs from ${chunkUrls.length} JS chunks...`,
            color: 'blue',
          }).start();
          inferredFromJs = await extractFromChunkUrls(chunkUrls, baseOrigin, (done, total) => {
            jsSpinner.text = `JS chunks: ${done}/${total}`;
          });
          jsSpinner.succeed(`Extracted ${inferredFromJs.length} potential endpoints from JS chunks`);
        }
      } catch (err) {
        console.log(chalk.yellow(`  JS extract failed: ${err.message}`));
      }
    }

    const classifiedWithJs = { ...classified, inferredFromJs };

    // --- Phase 3: AI Analysis (optional) ---
    let analyzed;

    const siteContext = {
      url: opts.url,
      title: siteTitle || '',
      pagesVisited: visitedPages.length,
      duration: `${crawlDuration}s`,
    };

    if (opts.ai) {
      const aiKey = opts.aiProvider === 'claude'
        ? process.env.ANTHROPIC_API_KEY
        : process.env.OPENAI_API_KEY;

      if (!aiKey) {
        console.log(chalk.yellow(
          `\n  Warning: ${opts.aiProvider.toUpperCase()} API key not found in .env file.`
        ));
        console.log(chalk.yellow('  Skipping AI analysis. Set the key in .env or use --no-ai\n'));
        analyzed = {
          ...classifiedWithJs,
          rest: classified.rest.map((e) => ({ ...e, aiAnalysis: null })),
          graphql: classified.graphql.map((e) => ({ ...e, aiAnalysis: null })),
          sse: classified.sse.map((e) => ({ ...e, aiAnalysis: null })),
          websockets: classified.websockets.map((e) => ({ ...e, aiAnalysis: null })),
        };
      } else {
        const totalEndpoints =
          classified.summary.uniqueRestEndpoints +
          classified.summary.uniqueGraphQLEndpoints +
          classified.summary.uniqueSSEEndpoints +
          classified.summary.uniqueWsEndpoints;

        const aiSpinner = ora({
          text: `Analyzing ${totalEndpoints} endpoints with ${opts.aiProvider}...`,
          color: 'magenta',
        }).start();

        const aiAnalyzer = new AIAnalyzer(opts.aiProvider);
        aiAnalyzer.onProgress((msg) => {
          aiSpinner.text = msg;
        });

        try {
          analyzed = await aiAnalyzer.analyze(classifiedWithJs, siteContext);
          analyzed.inferredFromJs = classifiedWithJs.inferredFromJs;
          aiSpinner.succeed(`AI analysis complete (${totalEndpoints} endpoints)`);
        } catch (err) {
          aiSpinner.fail(`AI analysis failed: ${err.message}`);
          analyzed = {
            ...classifiedWithJs,
            rest: classified.rest.map((e) => ({ ...e, aiAnalysis: null })),
            graphql: classified.graphql.map((e) => ({ ...e, aiAnalysis: null })),
            sse: classified.sse.map((e) => ({ ...e, aiAnalysis: null })),
            websockets: classified.websockets.map((e) => ({ ...e, aiAnalysis: null })),
          };
        }
      }
    } else {
      analyzed = {
        ...classifiedWithJs,
        rest: classified.rest.map((e) => ({ ...e, aiAnalysis: null })),
        graphql: classified.graphql.map((e) => ({ ...e, aiAnalysis: null })),
        sse: classified.sse.map((e) => ({ ...e, aiAnalysis: null })),
        websockets: classified.websockets.map((e) => ({ ...e, aiAnalysis: null })),
      };
    }

    // --- Phase 4: Generate Report ---
    const reportSpinner = ora({ text: 'Generating reports...', color: 'green' }).start();

    const outputDir = path.resolve(opts.output);
    const reporter = new ReportGenerator(outputDir);
    const { jsonPath, mdPath, apiInterfacesMdPath, apiInterfacesJsonPath } = reporter.generate(analyzed, siteContext);

    reportSpinner.succeed('Reports generated');

    // --- Summary ---
    const totalDuration = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log('');
    console.log(chalk.bold.green('  Done!') + chalk.gray(` (${totalDuration}s)`));
    console.log('');
    console.log(chalk.white('  Reports:'));
    console.log(chalk.gray(`    Full JSON: ${jsonPath}`));
    console.log(chalk.gray(`    Full MD:   ${mdPath}`));
    if (apiInterfacesMdPath) {
      console.log(chalk.cyan(`    API 接口报告: ${apiInterfacesMdPath}`));
      console.log(chalk.gray(`    API 接口 JSON: ${apiInterfacesJsonPath}`));
    }
    console.log('');

    printQuickSummary(analyzed);

  } catch (err) {
    spinner.fail(`Fatal error: ${err.message}`);
    await crawler.close();
    process.exit(1);
  }
}

function printQuickSummary(analyzed) {
  if (analyzed.rest.length > 0) {
    console.log(chalk.bold.white('  REST API Endpoints:'));
    analyzed.rest.slice(0, 10).forEach((ep, i) => {
      const purpose = ep.aiAnalysis?.purpose || '';
      const purposeStr = purpose ? chalk.gray(` - ${purpose}`) : '';
      console.log(chalk.cyan(`    ${i + 1}. ${ep.method} ${ep.urlPattern}`) + purposeStr);
    });
    if (analyzed.rest.length > 10) {
      console.log(chalk.gray(`    ... and ${analyzed.rest.length - 10} more`));
    }
    console.log('');
  }

  if (analyzed.websockets.length > 0) {
    console.log(chalk.bold.white('  WebSocket Endpoints:'));
    analyzed.websockets.forEach((ws, i) => {
      const purpose = ws.aiAnalysis?.purpose || '';
      const purposeStr = purpose ? chalk.gray(` - ${purpose}`) : '';
      console.log(chalk.magenta(`    ${i + 1}. ${ws.urlPattern}`) + purposeStr);
    });
    console.log('');
  }

  if (analyzed.graphql.length > 0) {
    console.log(chalk.bold.white('  GraphQL Endpoints:'));
    analyzed.graphql.forEach((ep, i) => {
      const purpose = ep.aiAnalysis?.purpose || '';
      console.log(chalk.yellow(`    ${i + 1}. ${ep.urlPattern}`) + chalk.gray(` - ${purpose}`));
    });
    console.log('');
  }

  if (analyzed.inferredFromJs && analyzed.inferredFromJs.length > 0) {
    console.log(chalk.bold.white('  Inferred from JS chunks:'));
    const http = analyzed.inferredFromJs.filter((e) => e.type === 'http').slice(0, 8);
    const ws = analyzed.inferredFromJs.filter((e) => e.type === 'websocket').slice(0, 5);
    http.forEach((e, i) => console.log(chalk.blue(`    ${i + 1}. [HTTP] ${e.url}`)));
    ws.forEach((e, i) => console.log(chalk.blue(`    ${i + 1}. [WS] ${e.url}`)));
    if (analyzed.inferredFromJs.length > 13) {
      console.log(chalk.gray(`    ... and ${analyzed.inferredFromJs.length - 13} more (see report)`));
    }
    console.log('');
  }
}

program.parse();
