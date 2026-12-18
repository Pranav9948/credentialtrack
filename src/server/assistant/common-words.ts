/**
 * The ONLY words that can reach the model without standing in approved text (privacy.ts). Grammar,
 * nothing with content: no person, place, event, number or opinion can be told with them. "will"
 * and "may" are left out, because they are names too.
 */
const GRAMMAR = `
a an the i you we they it my your our their its this that these those someone
what which why how when where who
is are am was were be been do does did have has had can could should must need
not no never without only nor neither none nothing unless except instead avoid other
and or but if then than because
of to in on at by for from with into onto off up down over under before after during between
until while again
much many long often more less first next last each every any all
mean difference explain describe define list compare show tell
`;

/**
 * Everyday words that do not cause a refusal. They are NOT sent, unless the approved text has them.
 *
 * This is an ALLOW list: whatever is missing here must stand in the approved material, or the
 * question is refused. So leave out, when adding words: first names and surnames ("grace",
 * "mark"), places, days and months, family members, illnesses, big numbers, and words about one
 * person ("he", "her"). "will" and "may" are names too, but English needs them.
 */
const LIST = `
a an the this that these those some any each every all both either neither no none other another
such same own more most less least many much few several enough only just also too very quite
rather almost even ever never always often usually sometimes again already still yet once twice
not nor and or but if then else when while whenever where wherever because since so than as like
unless until till although though whether however therefore instead otherwise per via
of to in on at by for from with without within into onto out off up down over under above below
between among through during before after behind beside near next against across along around
about inside outside toward towards upon
i me my mine myself we us our ours you your yours yourself they them their theirs themselves it its
itself one ones who whom whose someone somebody anyone anybody everyone everybody nobody person
people something anything everything nothing
what which why how
am is are was were be been being do does did done doing have has had having can could will would
shall should may might must need ought cannot
don't doesn't didn't isn't aren't wasn't weren't can't couldn't won't wouldn't shouldn't haven't
hasn't hadn't mustn't what's that's it's there's here's who's how's where's i'm i've i'd i'll
we're we've they're you're let's
there here now later first second third last finally soon early late
two three four five six seven eight nine ten zero half
yes please thanks thank hello hi ok okay
ask answer explain describe tell say said show list name define mean meaning compare summarise
summarize give given get got go going come keep kept let make made put set take taken use used using
start begin stop end finish continue happen change choose check clean close open cover create cut
decide find follow help hold include know known learn leave look move prepare prevent protect
read reduce remember remove replace report require return see seen select send store support teach
tell test think touch try turn understand wait want wash wear work write written avoid allow apply
become bring call cause contain count do dispose done dry expect fill fit handle identify improve
increase lift measure observe perform place practise practice press provide pull push record repeat
respond rinse share sit stand step supply tie throw train wipe need recommend recommended required
allowed correct correctly incorrect right wrong good better best bad worse worst safe safely unsafe
safety important main basic simple easy hard difficult possible impossible necessary different
similar common general special specific normal usual full empty new old big small large short long
longer shorter high higher low lower wide deep quick quickly slow slowly fast hot warm cold wet
ready sure clear clearly careful carefully sterile dirty
material materials text page pages chapter section part parts topic course module lesson training
example examples question information word words term table figure picture rule rules guideline
guidelines policy policies procedure procedures process method methods way ways step steps stage
stages type types kind kinds form forms level levels point points purpose reason reasons result
results difference differences advantage disadvantage benefit benefits risk risks danger dangerous
hazard problem problems mistake mistakes error errors sign signs symptom symptoms cause causes
effect effects requirement requirements rule order list total amount number size time times second
seconds minute minutes hour hours day days week weeks month months year years moment temperature
degree degrees percent length weight distance
thing things place side top bottom front back left middle edge area surface room equipment item
items tool tools product products container bag box bin bottle lid label paper towel towels water
soap gel glove gloves mask masks gown gowns apron aprons hand hands finger fingers arm arms foot feet
leg legs head face eye eyes mouth nose skin body
staff team worker workers learner learners trainer trainers nurse nurses doctor doctors patient
patients client clients resident residents
care caring hygiene emergency
`;

const toSet = (list: string): ReadonlySet<string> => new Set(list.split(/\s+/).filter(Boolean));
export const GRAMMAR_WORDS = toSet(GRAMMAR);
export const COMMON_WORDS = toSet(LIST + GRAMMAR);
