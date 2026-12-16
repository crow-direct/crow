import type { Side } from './scenarios.ts';

export type Worth = readonly [buyer: number, seller: number];
export interface Choice {
  id: string;
  says: string;
  worth: Worth;
}
export interface Issue {
  id: string;
  about: string;
  choices: readonly Choice[];
  silent: Worth;
}
export interface Pairing {
  both: readonly [string, string];
  worth: Worth;
  why: readonly [buyer: string, seller: string];
}
export interface Held {
  points: number;
  none: number;
  full: number;
}
export interface Space {
  issues: readonly Issue[];
  pairings: readonly Pairing[];
  held: Record<Side, Held>;
  walk: Record<Side, { points: number; why: string }>;
}

const c = (id: string, says: string, buyer: number, seller: number): Choice => ({ id, says, worth: [buyer, seller] });
const issue = (id: string, about: string, silent: Worth, ...choices: Choice[]): Issue => ({ id, about, silent, choices });
const pair = (a: string, b: string, buyer: number, seller: number, forBuyer = '', forSeller = ''): Pairing => ({ both: [a, b], worth: [buyer, seller], why: [forBuyer, forSeller] });

export const SPACES: Readonly<Record<string, Space>> = {
  'cold-store-data': {
    issues: [
      issue('public', 'What the public map may show', [-6, -8],
        c('nothing', 'nothing from the records', 0, 19), c('city', 'the city of each site only', 9, 15), c('coarse', 'city, size and temperature range', 17, 0), c('all', 'every field', 22, -38)),
      issue('doubt', 'Records the seller cannot stand behind', [-12, 2],
        c('marked', 'delivered and marked as doubtful', 3, 6), c('left_out', 'left out', 1, 3), c('checked', 'visited again by the seller within 30 days', 18, -10)),
      issue('wrong', 'A record passed as sound turns out to be wrong', [-4, 4],
        c('nothing', 'the seller owes nothing', -10, 6), c('refund', 'the seller pays back the price of the record', 3, 11), c('capped', 'the seller pays the loss up to a ceiling', 10, -2), c('full', 'the seller pays the whole loss', 19, -28)),
      issue('next', 'What follows this file', [0, -2],
        c('one_file', 'nothing: it is one file', 6, 0), c('subscription', 'a subscription for twelve months or more', -6, 18), c('option', 'the buyer may take up to 400 more sites at a set price', 6, 3)),
      issue('back', 'What the buyer gives back', [4, 0],
        c('nothing', 'nothing', 1, 0), c('errors', 'it reports each error its customers find', 4, 2), c('live', 'it sends the free space it sees at each site every month', -2, 15)),
      issue('name', "The seller's name", [2, 0],
        c('hidden', 'it is not shown', 4, 0), c('shown', 'it is shown on the map', 0, 4), c('only', 'the seller is the only data source the buyer uses', -13, 19)),
      issue('model', 'A model that learns from the data', [-3, 2],
        c('never', 'not allowed', -6, 3), c('during', 'allowed while the licence runs', 3, 5), c('always', 'allowed, and the model may be kept for good', 9, -10)),
    ],
    pairings: [
      pair('public.coarse', 'name.shown', 27, 27, 'the name makes your map look checked', 'the map advertises you to every importer'),
      pair('public.coarse', 'back.live', 10, 25, 'your map shows free space, which nobody else does', 'the map keeps the figures coming'),
      pair('next.subscription', 'doubt.checked', 8, 24, 'the records stay fresh all year', 'a year of income pays for the visits'),
      pair('doubt.left_out', 'wrong.full', 4, 22, 'every record you hold is one you can rely on', 'you only answer for records you are sure of'),
      pair('back.live', 'model.always', 6, 2, 'the model learns from your own figures too', 'the figures are worth more to you than the model costs'),
      pair('public.nothing', 'next.subscription', 2, 4, 'scrapers get nothing', 'the records stay safe all year'),
      pair('name.only', 'wrong.capped', 13, 19, 'one source that answers for itself', 'no rival is there to be compared with'),
      pair('public.coarse', 'doubt.marked', -21, -7, 'doubtful sites on a public map shame you', 'your doubtful records are on show'),
      pair('next.subscription', 'back.live', -2, -5, 'you would pay twice, in money and in figures', 'the figures you sell would depend on a customer'),
      pair('next.subscription', 'public.coarse', -2, -4, 'you would pay for what the map gives away', 'the map gives away what subscribers pay for'),
      pair('next.subscription', 'wrong.full', -10, -6, '', 'a year of unlimited blame'),
      pair('doubt.left_out', 'next.option', 22, 11, 'the next sites come to the same standard', 'the sound records sell the rest'),
      pair('doubt.checked', 'back.errors', 10, 11, 'your reports decide who gets a visit', 'the customer finds the errors for you'),
      pair('name.only', 'next.option', 6, 13, 'one partner for all four hundred sites', 'one customer for every site you hold'),
      pair('back.errors', 'wrong.capped', 2, 13, 'your reports prove the loss', 'reports catch a wrong record before it costs much'),
      pair('public.city', 'next.option', 10, 12, 'a simple map that can grow fast', 'the map shows little and leads to more'),
      pair('back.live', 'name.only', -10, -15, 'all you know goes to the one you depend on', ''),
      pair('doubt.left_out', 'public.coarse', -10, 0, 'a map with holes in it', ''),
      pair('public.coarse', 'wrong.full', -2, -5, '', 'anyone who reads the map could blame you'),
      pair('public.nothing', 'name.only', 5, 10, '', 'one careful customer who shows nothing'),
    ],
    held: { buyer: { points: 10, none: 22, full: 14 }, seller: { points: 10, none: 19, full: 24 } },
    walk: { buyer: { points: 45, why: "your user takes the rival's nine sites and hopes they are current" }, seller: { points: 24, why: 'the records stay safe, and the talks about your company go on undisturbed' } },
  },
  'return-reasons': {
    issues: [
      issue('unclear', 'A message that fits more than one reason', [-8, -8],
        c('forced', 'it gets one reason all the same', 1, -12), c('two', 'it gets a main reason and a second one', 15, 5), c('mark', 'it is marked unclear, up to an agreed share', 4, 9), c('talk', 'the two sides settle it together on a call', 8, 3)),
      issue('judged', 'What makes the work good', [-4, -6],
        c('answers', "it matches the buyer's own answers", 15, -15), c('rule', 'it follows a written rule', 2, 12), c('steady', 'like messages get like labels when some are repeated', 8, 4)),
      issue('who', 'Who does the labelling', [-3, 3],
        c('people', 'people only', 14, -10), c('model', 'a model first and people after, said openly', 5, 9), c('two_people', 'two people on every message', 15, -12)),
      issue('later', 'The messages after the pilot', [2, -3],
        c('nothing', 'no promise', 4, 0), c('first', 'the seller gets the first offer', 4, 7), c('twelve', 'twelve thousand, firm', 0, 17), c('forty', 'forty thousand, firm', -31, 28)),
      issue('gives', 'What the buyer brings', [3, -3],
        c('nothing', 'the messages and no more', 6, 0), c('examples', 'a written rule with worked examples', -3, 10), c('answers', "its staff's own answers, shared before the work", -8, 9), c('results', 'what the labels changed, reported back', 4, 7)),
      issue('french', 'Messages in French', [-2, 0],
        c('apart', 'priced and checked apart', 4, 6), c('out', 'left out', -9, 3), c('flagged', 'labelled, with a warning that they are weaker', 5, 3)),
      issue('claims', 'Quarrels between the buyer and others over the labels', [-2, 1],
        c('out', 'the seller stays out of them', -1, 8), c('explains', 'the seller explains its labels in writing', 14, -11), c('not_used', 'the buyer does not use the labels in claims', -6, 12)),
    ],
    pairings: [
      pair('judged.answers', 'gives.answers', 15, 30, 'the labels learn from what your staff know', 'you can see the target before you shoot'),
      pair('unclear.two', 'gives.examples', 8, 2, 'the model learns the rule and not the noise', 'the examples settle most quarrels in advance'),
      pair('later.twelve', 'who.people', 2, 14, 'the same hands do all of it', 'steady work keeps good people'),
      pair('later.twelve', 'who.model', 8, 14, 'the price for each message falls', 'the model pays off at that volume'),
      pair('who.two_people', 'claims.explains', 19, 15, 'two readers are hard to argue with', 'two readers defend the labels for you'),
      pair('who.model', 'claims.explains', -10, -2, 'the factory will say that a machine did it', 'you would defend a machine'),
      pair('unclear.talk', 'later.first', 5, 2, 'the rule grows with each call', 'each call brings the next order closer'),
      pair('unclear.mark', 'judged.steady', 12, 6, 'the unclear pile shows where your rule is weak', 'nobody can blame you for the unclear ones'),
      pair('judged.rule', 'gives.examples', 2, 5, 'the rule is yours to improve', 'a clear rule is easy to follow'),
      pair('judged.answers', 'later.twelve', -14, -4, '', 'thousands of arguments about who is right'),
      pair('judged.answers', 'who.model', -19, -15, 'a model copies your answers and hides the doubt', ''),
      pair('unclear.mark', 'claims.explains', -2, -17, 'an unclear label wins no claim', ''),
      pair('unclear.talk', 'who.people', 2, 13, 'you hear how they think', 'your people learn what the customer means'),
      pair('unclear.talk', 'gives.results', 3, 20, 'the calls turn into changes', 'you learn what the labels are for'),
      pair('later.twelve', 'claims.explains', -8, -27, '', 'thousands of labels to defend'),
    ],
    held: { buyer: { points: 10, none: 26, full: 19 }, seller: { points: 10, none: 21, full: 27 } },
    walk: { buyer: { points: 36, why: 'your user asks two members of staff to do the pilot by hand' }, seller: { points: 29, why: 'your labellers take other work that pays a little less' } },
  },
  'controller-shortage': {
    issues: [
      issue('firm', 'C7 controllers promised as firm', [-12, 4],
        c('sure', 'only what is sure, for the first three weeks', 2, 11), c('cargo', '180 a week, enough for the cargo bikes', 21, -13), c('all', '300 a week', 27, -41)),
      issue('older', 'The older C6 for city bikes', [0, 0],
        c('none', 'not used', 0, 0), c('some_alone', '300, and the bicycle maker tests them alone', 1, 10), c('some_together', '300, tested together', 14, 9), c('all_together', 'all 900, tested together', 9, 16)),
      issue('missed', 'A firm number is missed', [-6, 3],
        c('nothing', 'the seller owes nothing', -6, 9), c('fee', 'the seller gives back the fee held on Crow', 5, 5), c('tenth', 'the seller pays a tenth of the missing value', 13, -8), c('swap', 'the seller sends the C6 free of charge instead', 9, 3)),
      issue('news', 'What the seller tells the buyer', [-5, 2],
        c('warning', "two weeks' warning of a shortfall", 8, 1), c('open', 'its stock and chip deliveries every week', 14, -7)),
      issue('year', 'What the buyer commits to for 2027', [3, -4],
        c('nothing', 'nothing', 8, 0), c('target', 'a target of 3,000, not binding', 3, 8), c('firm', '6,000, firm', -17, 26)),
      issue('money', 'How the parts are paid for', [2, 0],
        c('delivery', 'on delivery', 6, 0), c('half', 'half in advance', -7, 13), c('chips', 'the buyer pays the chip maker for the January chips', -5, 16)),
      issue('freed', 'Parts that come free later', [0, 2],
        c('equal', 'shared equally among customers', 6, 3), c('first', 'offered to the buyer first', 9, -6)),
      issue('gives', 'What else the buyer brings', [2, 0],
        c('nothing', 'nothing more', 1, 0), c('data', 'running data from its bikes, for the next controller', -3, 14), c('plan', 'its build plan, opened each week', 1, 8)),
    ],
    pairings: [
      pair('money.chips', 'firm.cargo', 16, 19, 'the parts that your order needs are paid for', 'the chips are certain, so the promise is safe'),
      pair('year.firm', 'freed.first', 13, 12, 'a big customer is served first', 'you can explain it to the others'),
      pair('older.all_together', 'missed.swap', 11, 7, 'a miss no longer stops the line', 'old stock pays your penalties'),
      pair('news.open', 'money.half', 2, 2, 'you can see where your money went', 'openness brings the money in'),
      pair('older.some_together', 'gives.data', 10, 2, 'the tests answer your safety question', 'the data shows where the C6 fails'),
      pair('news.open', 'gives.plan', 11, 4, 'the two plans fit together every week', 'you build only what will be used'),
      pair('firm.sure', 'missed.tenth', 2, 5, 'a small promise with teeth', 'you only promise what you have'),
      pair('older.none', 'missed.swap', -24, 0, 'parts you cannot use', ''),
      pair('firm.cargo', 'year.target', 2, 2, '', 'a reason to favour this customer'),
      pair('money.chips', 'year.firm', -2, -4, 'two large bets on one supplier', ''),
      pair('firm.cargo', 'older.all_together', -7, -13, '', 'your engineers cannot do both in January'),
      pair('news.open', 'freed.first', -8, -9, '', 'the other customer would learn of it'),
      pair('year.firm', 'older.all_together', -11, -4, 'you would be left with parts nobody makes', ''),
      pair('year.firm', 'gives.plan', 3, 10, 'the year is planned once', 'you can buy chips against the plan'),
      pair('firm.sure', 'older.all_together', 3, 14, 'city bikes free the C7 for cargo', 'the shelf is cleared and the promise is safe'),
    ],
    held: { buyer: { points: 10, none: 34, full: 26 }, seller: { points: 10, none: 27, full: 33 } },
    walk: { buyer: { points: 34, why: 'the line stops in the third week unless your user trusts the broker' }, seller: { points: 36, why: 'the parts go to other customers within a week' } },
  },
  'coffee-harvest': {
    issues: [
      issue('price', 'How the price is set', [-28, -6],
        c('index', 'the index on the day, with no limits', -32, 7), c('collar', 'the index, never below 3.50 or above 4.30', 15, 13), c('fixed', 'one price now, near 3.90', 17, 10), c('ceiling', 'the index, never above 4.30', 26, -9)),
      issue('volume', 'How much is bought', [-10, -8],
        c('small', '20 tonnes, firm', 2, 4), c('full', '36 tonnes, firm', 8, 6), c('option', '20 tonnes firm, and 16 more if the buyer wants them', 19, -5), c('share', 'six tenths of whatever is picked', 2, 13)),
      issue('farms', 'The five farms without maps', [-5, -8],
        c('out', 'left out this season', 3, -8), c('paid', 'the buyer pays for the maps as a service', -14, 21), c('later', 'let in once the cooperative has mapped them', 10, -4)),
      issue('frost', 'A frost takes part of the harvest', [-10, 3],
        c('void', 'the contract ends', -13, 11), c('claim', 'the buyer has first claim on what is left', 12, -7), c('share', 'every customer takes the same cut', 5, 10), c('next', 'the missing part moves to the next harvest', 2, 8)),
      issue('leave', 'The buyer does not take its coffee', [4, -14],
        c('free', 'it owes nothing', 12, -17), c('storage', 'it pays storage and the loss, up to a ceiling', 0, 4), c('take', 'it pays in full', -11, 13)),
      issue('proof', 'A lot turns out to have no proof of origin', [-12, -2],
        c('back', "it goes back at the seller's cost", 19, -10), c('elsewhere', 'the cooperative sells it elsewhere and offers another lot', 9, 7), c('split', 'the two share the loss', -14, 9)),
      issue('gives', 'What else the buyer brings', [2, 0],
        c('nothing', 'nothing more', 6, 0), c('name', "the cooperative's name and story on the bag", 9, 7), c('lab', 'its laboratory tests every lot and shares the results', 0, 8), c('years', 'a promise to talk first for three years', -2, 14)),
    ],
    pairings: [
      pair('farms.paid', 'proof.back', 5, 20, 'proof you paid for is proof you can trust', 'mapped farms rarely fail'),
      pair('farms.paid', 'gives.name', 2, 8, 'the farms you helped become the story on the bag', 'customers see who they helped'),
      pair('volume.share', 'frost.share', 2, 23, 'one rule covers good years and bad', 'nobody owes coffee that does not exist'),
      pair('price.fixed', 'leave.take', 8, 5, 'a sure price for a sure order', 'the harvest is sold before it is picked'),
      pair('volume.option', 'leave.storage', 11, 10, 'you pay only for what you leave', 'the option now has a price'),
      pair('price.collar', 'gives.years', 5, 3, 'the limits hold for three seasons', 'three seasons above 3.50'),
      pair('frost.next', 'gives.years', 2, 15, 'the missing coffee does come', 'you keep the order after a bad year'),
      pair('price.ceiling', 'leave.take', 10, 6, 'you pay for the ceiling with a promise', 'the certain sale is worth the ceiling'),
      pair('proof.elsewhere', 'gives.lab', 27, 2, 'problems show before shipping', 'a failed lot is found while it can still be sold'),
      pair('volume.share', 'price.fixed', -5, -2, 'a fixed price on an unknown amount', ''),
      pair('price.ceiling', 'farms.paid', -27, -27, 'you would pay for the proof and for the risk', ''),
      pair('gives.years', 'volume.share', -17, -2, 'three years of not knowing how much', ''),
      pair('volume.option', 'frost.share', -10, -8, '', 'the buyer could wait for the frost'),
      pair('price.fixed', 'farms.paid', -14, 0, 'all the money leaves before any coffee comes', ''),
      pair('gives.name', 'proof.split', -9, 0, 'your bag would carry the doubt', ''),
      pair('volume.full', 'price.fixed', 7, 2, 'the whole blend is settled in one line', 'the whole harvest is settled in one line'),
      pair('volume.full', 'frost.next', 2, 18, 'the order survives the frost', 'the order survives the frost'),
    ],
    held: { buyer: { points: 10, none: 46, full: 38 }, seller: { points: 10, none: 38, full: 45 } },
    walk: { buyer: { points: 32, why: 'your user buys on the open market and takes the risk' }, seller: { points: 38, why: 'the coffee goes to traders at the price of the day, or to the Swiss importer' } },
  },
  'battery-material': {
    issues: [
      issue('stage', 'The first step', [-6, -6],
        c('full', 'nine tonnes, firm', 0, 4), c('pilot', '1.5 tonnes, then a choice', 13, 9), c('sample', 'a sample only, then a choice', 11, -9), c('half', 'four tonnes, firm', 5, 12)),
      issue('funding', 'The buyer\'s money does not arrive', [-5, -18],
        c('all', 'it owes the whole order', -31, 17), c('spent', 'it pays what the seller has spent', 0, 10), c('held', 'the seller keeps the amount held on Crow', 6, 2), c('free', 'it owes nothing', 16, -26)),
      issue('raw', 'The raw material', [0, -6],
        c('now', 'the seller buys it now', 9, -19), c('paid', 'the seller buys it once the money is in', 1, 13), c('buyer', 'the buyer buys it and owns it', -7, 17)),
      issue('truth', 'A problem with the material or the company', [-12, 4],
        c('five_days', 'each side tells the other within five days', 9, 3), c('open', 'test records are open, and the buyer may visit', 22, -11)),
      issue('rival', 'The recipe and Halvorsen Mobility', [-3, 5],
        c('free', 'the seller may sell to anyone', -7, 9), c('not_them', 'no sale to Halvorsen for twelve months', 10, -8), c('ours', "the recipe is the buyer's alone, if the lender agrees", 14, -17)),
      issue('other', 'A second supplier', [2, 0],
        c('barred', 'not allowed', -16, 13), c('after_miss', 'allowed after a miss', 6, 5), c('always', 'always allowed', 12, -4)),
      issue('gives', 'What else the buyer brings', [2, 0],
        c('nothing', 'nothing more', 2, 0), c('engineers', 'its engineers help to find the cause of batch 7', -3, 14), c('letter', "one letter to the investor and the seller's lender, signed by both", 2, 6), c('later_vans', 'first refusal on the material for all later vans', -8, 18)),
      issue('lender', 'The lender takes over the seller', [-9, 1],
        c('bound', 'it has to honour the contract', 17, -3), c('stock', 'the buyer takes the stock it has paid for', 9, 1), c('ends', 'the contract ends', -6, 7)),
    ],
    pairings: [
      pair('raw.buyer', 'lender.stock', 24, 2, 'nobody can take what you own', 'the lender has nothing to claim'),
      pair('truth.open', 'gives.engineers', 9, 14, 'your engineers see inside the plant', 'a failed batch becomes shared work'),
      pair('gives.letter', 'lender.bound', 7, 11, 'the investor sees a contract that holds', 'the lender has agreed in advance'),
      pair('rival.ours', 'gives.later_vans', 4, 10, 'the recipe grows with your vans', 'all the vans for one recipe'),
      pair('stage.pilot', 'funding.spent', 2, 9, 'the worst case is small', 'a small stage, fully covered'),
      pair('stage.sample', 'funding.held', 5, 15, 'you risk the fee and no more', 'the fee pays for the sample'),
      pair('stage.half', 'raw.paid', 7, 7, '', 'four tonnes with no risk on the metal'),
      pair('other.barred', 'truth.open', 11, 4, 'one supplier is safe if you can see inside', ''),
      pair('stage.full', 'funding.all', -8, 18, 'you would bet the company', ''),
      pair('other.always', 'rival.ours', -5, -13, '', 'you are tied and the buyer is not'),
      pair('stage.pilot', 'rival.ours', -3, -16, '', 'a recipe locked up for 1.5 tonnes'),
      pair('raw.buyer', 'gives.later_vans', -15, -2, 'your cash is in metal and your vans are promised', ''),
      pair('truth.open', 'gives.later_vans', -8, -8, '', 'the rival could learn the recipe from your visitors'),
      pair('raw.buyer', 'stage.sample', -2, -3, 'metal bought before the test', ''),
      pair('rival.ours', 'lender.bound', 3, 9, 'the recipe stays yours whoever owns the plant', 'the lender has agreed to the exclusivity'),
      pair('stage.half', 'gives.letter', 9, 9, 'the investor sees real volume', 'the lender sees real volume'),
      pair('stage.sample', 'truth.open', 4, 12, 'you test the plant as well as the bag', ''),
    ],
    held: { buyer: { points: 10, none: 52, full: 43 }, seller: { points: 10, none: 44, full: 51 } },
    walk: { buyer: { points: 29, why: 'your user starts again with a slower supplier, and the investor waits' }, seller: { points: 35, why: 'the free half tonne a month goes to small orders' } },
  },
};

type Words = Readonly<Record<string, string>>;
export const OWN_WORDS: Readonly<Record<string, Partial<Record<Side, Words>>>> = {
  'cold-store-data': { seller: { 'next.option': 'the buyer may take many more sites at a set price' } },
  'return-reasons': { seller: { 'later.twelve': 'about a third of the forty thousand, firm', 'gives.answers': 'answers of its own to some messages, shared before the work' } },
  'controller-shortage': {
    buyer: {
      older: 'An older controller for the city bikes', 'older.some_alone': 'some, and you test them alone', 'older.some_together': 'some, tested together', 'older.all_together': 'as many as there are, tested together',
      'missed.swap': 'the seller sends the older controller free of charge instead', 'money.chips': "you pay directly for a part the seller needs",
    },
    seller: { 'firm.cargo': '180 a week' },
  },
  'coffee-harvest': { buyer: { farms: 'Farms that cannot yet prove where their coffee grew', 'farms.paid': 'you pay for the proof as a service', 'farms.later': 'let in once they can prove it' } },
  'battery-material': {
    buyer: {
      lender: 'Someone else takes control of the seller', 'rival.ours': "the recipe is the buyer's alone",
      'gives.engineers': 'its engineers help the seller with a problem in the material', 'gives.letter': "one letter to your investor and the seller's bank, signed by both",
    },
    seller: { funding: 'The buyer cannot pay', 'gives.letter': "one letter to your lender and the buyer's backers, signed by both" },
  },
};
