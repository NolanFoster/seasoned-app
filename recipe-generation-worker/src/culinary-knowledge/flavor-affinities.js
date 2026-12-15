/**
 * Structured Flavor Affinity Graph (Flavor Bible–inspired culinary pairings).
 *
 * Each entry maps an anchor ingredient to role-grouped flavor boosters
 * (umami, acid, aromatic, herb_spice, fat_richness, texture_finish) and
 * explicit allergen tags so deterministic pre-retrieval never suggests an
 * unsafe pairing.
 */

export const FLAVOR_AFFINITIES = Object.freeze([
  {
    id: 'tomato',
    aliases: ['tomato', 'tomatoes', 'crushed tomatoes', 'san marzano', 'marinara', 'tomato sauce', 'tomato paste', 'passata'],
    roles: {
      umami: [
        { item: 'anchovy paste', note: 'melts invisibly into warm oil to deepen savory richness', allergens: ['fish'] },
        { item: 'white miso', note: '1 tsp whisked into the base rounds sharpness with fermented umami', allergens: ['soy'] },
        { item: 'parmesan rind', note: 'simmered in the sauce for slow-released glutamate depth', allergens: ['milk'] },
        { item: 'dried porcini mushroom powder', note: 'earthy, allergen-free umami lift', allergens: [] }
      ],
      acid: [
        { item: 'sherry vinegar', note: '1 tsp off-heat sharpens long-simmered tomato sauces', allergens: [] },
        { item: 'aged balsamic vinegar', note: 'adds sweet-tart complexity to roasted tomatoes', allergens: [] }
      ],
      aromatic: [
        { item: 'toasted fennel seed', note: 'bloomed in oil for sweet anise warmth', allergens: [] },
        { item: 'basil stems', note: 'infused during simmering while reserving leaves for off-heat finish', allergens: [] }
      ],
      texture_finish: [
        { item: 'crispy garlic-herb pangrattato', note: 'toasted breadcrumb crunch over saucy pasta or braises', allergens: ['wheat'] },
        { item: 'toasted pine nuts', note: 'buttery crunch against bright tomato acidity', allergens: ['tree_nuts'] }
      ]
    },
    cuisineBridges: {
      italian: ['calabrian chili', 'dried oregano', 'basil'],
      mexican: ['charred poblanos', 'mexican oregano', 'lime zest'],
      indian: ['kasuri methi', 'garam masala', 'ginger'],
      mediterranean: ['harissa', 'smoked paprika', 'preserved lemon']
    }
  },
  {
    id: 'chicken',
    aliases: ['chicken', 'chicken breast', 'chicken thigh', 'chicken thighs', 'chicken drumsticks', 'rotisserie chicken', 'poultry'],
    roles: {
      umami: [
        { item: 'fish sauce', note: '1/2 tsp in braises or glazes amplifies savory depth without tasting fishy', allergens: ['fish'] },
        { item: 'white miso', note: 'whisked into pan glazes or marinades for rapid caramelization', allergens: ['soy'] },
        { item: 'porcini or shiitake mushrooms', note: 'adds rich meaty resonance to pan sauces and broths', allergens: [] }
      ],
      acid: [
        { item: 'lemon zest and juice', note: 'zest early for aroma, juice off-heat for brightness', allergens: [] },
        { item: 'dry white wine', note: 'deglazes fond cleanly with crisp fruit acidity', allergens: [] },
        { item: 'apple cider vinegar', note: 'cuts richness in creamy or braised chicken dishes', allergens: [] }
      ],
      herb_spice: [
        { item: 'fresh tarragon', note: 'classic French pairing with poultry and pan reductions', allergens: [] },
        { item: 'thyme and bay leaf', note: 'woody backbone for stocks, roasts, and braises', allergens: [] },
        { item: 'smoked paprika and coriander seed', note: 'warm, fragrant crust for roasted or seared chicken', allergens: [] }
      ],
      texture_finish: [
        { item: 'fried crispy shallots', note: 'sweet, shattering crunch over braised or sauced chicken', allergens: [] },
        { item: 'lemon-parsley gremolata', note: 'fresh, fragrant contrast on rich stews and roasts', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['dijon mustard', 'tarragon', 'shallots', 'white wine'],
      mexican: ['chipotle in adobo', 'cumin', 'lime', 'cilantro'],
      asian: ['ginger', 'scallion whites', 'toasted sesame oil', 'rice vinegar'],
      mediterranean: ['za\'atar', 'preserved lemon', 'sumac', 'garlic']
    }
  },
  {
    id: 'beef',
    aliases: ['beef', 'steak', 'short ribs', 'chuck roast', 'ground beef', 'brisket', 'sirloin', 'ribeye', 'flank steak'],
    roles: {
      umami: [
        { item: 'worcestershire sauce', note: 'fermented tamarind-savory boost for pan sauces and stews', allergens: ['fish'] },
        { item: 'soy sauce or tamari', note: '1 tsp deepens beefy browning in stews, chili, and ground meat', allergens: ['soy'] },
        { item: 'tomato paste', note: 'caramelized until brick-red for savory-sweet fond', allergens: [] },
        { item: 'dried porcini mushrooms', note: 'steeped in stock to multiply roasted-beef depth', allergens: [] }
      ],
      acid: [
        { item: 'red wine vinegar', note: 'a final splash lifts long-braised beef right before serving', allergens: [] },
        { item: 'dry red wine', note: 'tannins and acidity cut intramuscular fat in reductions', allergens: [] },
        { item: 'pickled shallots or capers', note: 'sharp briny pop against seared steak or rich ragu', allergens: [] }
      ],
      herb_spice: [
        { item: 'cracked black pepper and rosemary', note: 'piney aromatics that stand up to high-heat crust', allergens: [] },
        { item: 'star anise (1 whole pod)', note: 'hidden sweet-savory enhancer in beef broths and braises', allergens: [] },
        { item: 'juniper berries or thyme', note: 'brightens heavy winter braises', allergens: [] }
      ],
      texture_finish: [
        { item: 'horseradish gremolata', note: 'sharp heat + fresh herbs over rich roasts and braises', allergens: [] },
        { item: 'flaky sea salt', note: 'finished right after slicing for clean mineral crunch', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['shallots', 'thyme', 'cognac', 'dijon mustard'],
      italian: ['rosemary', 'sage', 'balsamic', 'garlic'],
      asian: ['star anise', 'ginger', 'black pepper', 'scallions'],
      mexican: ['ancho chili', 'cinnamon stick', 'cumin', 'lime']
    }
  },
  {
    id: 'pork',
    aliases: ['pork', 'pork chop', 'pork chops', 'pork shoulder', 'pork tenderloin', 'pork ribs', 'bacon', 'sausage', 'ground pork'],
    roles: {
      umami: [
        { item: 'fish sauce', note: 'rounds out sweet-savory glazes and slow-cooked pork', allergens: ['fish'] },
        { item: 'red or white miso', note: 'caramelizes beautifully on chops and tenderloin', allergens: ['soy'] },
        { item: 'roasted garlic', note: 'sweet savory base that matches pork fat', allergens: [] }
      ],
      acid: [
        { item: 'apple cider vinegar', note: 'classic brightener that cuts pork richness', allergens: [] },
        { item: 'whole-grain mustard', note: 'tangy bite and gentle emulsification in pan juices', allergens: [] },
        { item: 'fresh orange or lime juice', note: 'citrus aroma balances braised or roasted shoulder', allergens: [] }
      ],
      herb_spice: [
        { item: 'toasted fennel seed and sage', note: 'quintessential herbal lift for pork', allergens: [] },
        { item: 'allspice and smoked paprika', note: 'warmth for ribs, pulled pork, and chops', allergens: [] }
      ],
      texture_finish: [
        { item: 'quick-pickled red onions', note: 'crisp acidity against rich braised or grilled pork', allergens: [] },
        { item: 'toasted pumpkin seeds', note: 'nutty crunch without tree-nut allergens', allergens: [] }
      ]
    },
    cuisineBridges: {
      italian: ['fennel pollen', 'sage', 'rosemary', 'white wine'],
      mexican: ['achiote', 'orange juice', 'mexican oregano', 'cumin'],
      asian: ['five-spice', 'ginger', 'black vinegar', 'scallions'],
      american: ['apple cider', 'smoked paprika', 'mustard seed', 'thyme']
    }
  },
  {
    id: 'salmon_fish',
    aliases: ['salmon', 'cod', 'halibut', 'tilapia', 'trout', 'sea bass', 'mahi', 'fish', 'tuna'],
    roles: {
      umami: [
        { item: 'white miso', note: 'classic sweet-savory glaze for broiled or roasted fish', allergens: ['soy'] },
        { item: 'capers', note: 'briny savory bursts that brighten flaky fish', allergens: [] }
      ],
      acid: [
        { item: 'preserved lemon or fresh lemon zest', note: 'aromatic citrus without watering down crisp skin', allergens: [] },
        { item: 'yuzu or rice vinegar', note: 'clean floral acidity for rich salmon', allergens: [] }
      ],
      herb_spice: [
        { item: 'fresh dill and chives', note: 'delicate green aromatics folded in off-heat', allergens: [] },
        { item: 'fennel fronds and coriander', note: 'light citrusy-anise lift for roasted fish', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted sesame seeds', note: 'delicate crunch on glazed salmon', allergens: ['sesame'] },
        { item: 'crispy fried capers', note: 'salty, shattering garnish over pan-seared fish', allergens: [] }
      ]
    },
    cuisineBridges: {
      nordic: ['dill', 'mustard', 'lemon', 'horseradish'],
      mediterranean: ['capers', 'olives', 'fennel', 'oregano'],
      japanese: ['ginger', 'scallion', 'mirin', 'rice vinegar']
    }
  },
  {
    id: 'shrimp',
    aliases: ['shrimp', 'prawns', 'scallops', 'clams', 'mussels'],
    roles: {
      umami: [
        { item: 'shrimp shell quick stock', note: 'simmering peeled shells 10 min transforms pan sauces', allergens: ['shellfish'] },
        { item: 'roasted garlic oil', note: 'sweet aromatic base without scorching raw garlic', allergens: [] }
      ],
      acid: [
        { item: 'dry white wine and lemon juice', note: 'classic scampi acidity that balances butter', allergens: [] },
        { item: 'lime zest and juice', note: 'brightens grilled or spicy shellfish off-heat', allergens: [] }
      ],
      herb_spice: [
        { item: 'crushed red pepper flakes and smoked paprika', note: 'gentle heat that accentuates sweet shellfish', allergens: [] },
        { item: 'fresh parsley or cilantro stems', note: 'clean herbal lift', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted garlic breadcrumbs', note: 'crunch over buttery seafood pasta', allergens: ['wheat'] }
      ]
    },
    cuisineBridges: {
      italian: ['garlic', 'white wine', 'chili flakes', 'parsley'],
      cajun: ['smoked paprika', 'thyme', 'celery seed', 'cayenne'],
      thai: ['lemongrass', 'lime leaf', 'ginger', 'cilantro']
    }
  },
  {
    id: 'mushroom',
    aliases: ['mushroom', 'mushrooms', 'cremini', 'shiitake', 'portobello', 'oyster mushrooms', 'chanterelle', 'porcini'],
    roles: {
      umami: [
        { item: 'soy sauce or tamari', note: '1 tsp deglazes browned mushrooms into intensely savory glaze', allergens: ['soy'] },
        { item: 'nutritional yeast', note: 'dairy-free nutty umami boost for vegan mushroom sauces', allergens: [] }
      ],
      acid: [
        { item: 'dry sherry or marsala', note: 'nutty oxidized wine that mirrors earthy fungi', allergens: [] },
        { item: 'sherry vinegar', note: 'cuts rich butter-seared mushrooms cleanly', allergens: [] }
      ],
      herb_spice: [
        { item: 'fresh thyme and tarragon', note: 'classic woodsy herbs for browned mushrooms', allergens: [] },
        { item: 'freshly grated nutmeg (tiny pinch)', note: 'elevates creamy mushroom soups and sauces', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted hazelnuts or walnuts', note: 'earthy crunch over mushroom pasta or risotto', allergens: ['tree_nuts'] },
        { item: 'crispy sage leaves', note: 'fried in oil/butter as an aromatic shatter garnish', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['shallots', 'thyme', 'dry sherry', 'tarragon'],
      italian: ['sage', 'rosemary', 'garlic', 'black pepper'],
      asian: ['ginger', 'scallion', 'black vinegar', 'white pepper']
    }
  },
  {
    id: 'broth_soup',
    aliases: ['broth', 'stock', 'bone broth', 'chicken soup', 'beef soup', 'ramen', 'pho', 'consomme', 'soup', 'stew', 'chili'],
    roles: {
      umami: [
        { item: 'kombu strip (removed before boiling)', note: 'pure natural glutamates for crystal-clear savory depth', allergens: [] },
        { item: 'dried shiitake mushrooms', note: 'guanylate synergy with meat/kombu multiplies perceived richness', allergens: [] },
        { item: 'parmesan rind', note: 'simmered in vegetable or bean soups for velvety body', allergens: ['milk'] },
        { item: 'white or red miso stirred off-heat', note: 'preserves delicate fermented aroma when added below a boil', allergens: ['soy'] }
      ],
      acid: [
        { item: 'apple cider or sherry vinegar (1–2 tsp at finish)', note: 'wakes up flat long-simmered soups instantly', allergens: [] },
        { item: 'fresh lime or lemon squeeze', note: 'brightens aromatic broths right in the bowl', allergens: [] }
      ],
      aromatic: [
        { item: 'charred onion and ginger halves', note: 'roasting/charring cut surfaces adds deep caramelized sweetness to broths', allergens: [] },
        { item: 'toasted peppercorns, bay leaf, and coriander seed', note: 'layered spice perfume without clouding broth', allergens: [] }
      ],
      texture_finish: [
        { item: 'herb oil drizzle or chili crisp', note: 'aromatic fat finish on top of clear or pureed soups', allergens: [] },
        { item: 'toasted pepitas or crusty croutons', note: 'contrasting crunch on velvety pureed soups', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['leek greens', 'thyme', 'bay leaf', 'black peppercorns'],
      vietnamese: ['charred ginger', 'star anise', 'cinnamon', 'coriander seed'],
      japanese: ['kombu', 'dried shiitake', 'scallion whites', 'ginger'],
      mexican: ['charred onion', 'epazote', 'bay leaf', 'lime']
    }
  },
  {
    id: 'pasta',
    aliases: ['pasta', 'spaghetti', 'penne', 'rigatoni', 'fettuccine', 'linguine', 'macaroni', 'lasagna', 'orzo', 'gnocchi'],
    roles: {
      umami: [
        { item: 'parmigiano-reggiano or pecorino', note: 'finely grated off-heat into starchy water for glossy emulsion', allergens: ['milk'] },
        { item: 'sun-dried tomato paste', note: 'concentrated sweet-savory base', allergens: [] }
      ],
      acid: [
        { item: 'fresh lemon zest', note: 'lifts creamy or butter-based pastas without curdling', allergens: [] },
        { item: 'splash of dry white wine', note: 'brightens pan sauces before pasta joins the skillet', allergens: [] }
      ],
      herb_spice: [
        { item: 'freshly cracked black pepper toasted in pan', note: 'unlocks floral piperine heat (cacio e pepe principle)', allergens: [] },
        { item: 'red pepper flakes bloomed in olive oil', note: 'gentle background warmth throughout the sauce', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted garlic pangrattato', note: 'restaurant-style crispy breadcrumb topping', allergens: ['wheat'] },
        { item: 'torn fresh basil or parsley off-heat', note: 'volatile aroma right before plating', allergens: [] }
      ]
    },
    cuisineBridges: {
      italian: ['garlic', 'calabrian chili', 'lemon zest', 'basil'],
      mediterranean: ['capers', 'olives', 'oregano', 'lemon']
    }
  },
  {
    id: 'beans_legumes',
    aliases: ['beans', 'black beans', 'chickpeas', 'garbanzo', 'cannellini', 'white beans', 'lentils', 'kidney beans', 'pinto beans'],
    roles: {
      umami: [
        { item: 'kombu strip during cooking', note: 'softens skins and infuses clean savory minerality', allergens: [] },
        { item: 'smoked paprika and roasted garlic', note: 'rich, meaty backbone for plant-based bean pots', allergens: [] },
        { item: 'miso paste whisked into broth', note: 'turns simple white beans velvety and deeply savory', allergens: ['soy'] }
      ],
      acid: [
        { item: 'sherry vinegar or red wine vinegar', note: 'essential brightener after beans are tender (never before softening)', allergens: [] },
        { item: 'fresh lime or lemon juice', note: 'cuts starchiness at the finish', allergens: [] }
      ],
      herb_spice: [
        { item: 'toasted cumin seed and bay leaf', note: 'earthy aromatic foundation', allergens: [] },
        { item: 'rosemary sprig or epazote', note: 'fragrant herbal depth during simmering', allergens: [] }
      ],
      texture_finish: [
        { item: 'good extra-virgin olive oil drizzle + flaky salt', note: 'luxurious finish over creamy simmered beans', allergens: [] },
        { item: 'crispy fried shallots or pickled red onion', note: 'bright crunch against creamy legumes', allergens: [] }
      ]
    },
    cuisineBridges: {
      italian: ['rosemary', 'sage', 'garlic', 'olive oil'],
      mexican: ['cumin', 'mexican oregano', 'chipotle', 'lime'],
      indian: ['turmeric', 'ginger', 'mustard seed', 'garam masala'],
      mediterranean: ['za\'atar', 'lemon zest', 'sumac', 'parsley']
    }
  },
  {
    id: 'potato',
    aliases: ['potato', 'potatoes', 'yukon gold', 'russet', 'sweet potato', 'sweet potatoes', 'mash', 'mashed potatoes'],
    roles: {
      umami: [
        { item: 'roasted garlic cloves', note: 'mashed or tossed in for sweet savory richness', allergens: [] },
        { item: 'white miso butter', note: 'extraordinary umami depth in mashed or roasted potatoes', allergens: ['soy', 'milk'] }
      ],
      acid: [
        { item: 'malt or sherry vinegar splash', note: 'wakes up crispy roasted potatoes right out of the oven', allergens: [] },
        { item: 'lime zest (for sweet potatoes)', note: 'cuts natural sweetness cleanly', allergens: [] }
      ],
      herb_spice: [
        { item: 'rosemary infused in oil first', note: 'perfumes oil without burning needles', allergens: [] },
        { item: 'fresh chives and white pepper', note: 'clean aromatic finish', allergens: [] }
      ],
      texture_finish: [
        { item: 'flaky sea salt right after roasting', note: 'adheres to hot oil for shattering crust', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['chives', 'thyme', 'garlic', 'shallot'],
      indian: ['mustard seed', 'turmeric', 'cumin', 'cilantro']
    }
  },
  {
    id: 'brassica_veg',
    aliases: ['broccoli', 'cauliflower', 'brussels sprouts', 'cabbage', 'kale', 'bok choy'],
    roles: {
      umami: [
        { item: 'nutritional yeast or parmesan', note: 'savory crust on high-heat roasted brassicas', allergens: [] },
        { item: 'white miso glaze', note: 'caramelizes deeply on roasted cauliflower or sprouts', allergens: ['soy'] }
      ],
      acid: [
        { item: 'lemon zest and juice off-heat', note: 'counters sulfurous bitterness and keeps greens vibrant', allergens: [] },
        { item: 'balsamic or apple cider vinegar glaze', note: 'sweet-tart contrast on charred edges', allergens: [] }
      ],
      herb_spice: [
        { item: 'toasted coriander and red pepper flakes', note: 'warmth and citrusy spice', allergens: [] },
        { item: 'smoked paprika and cumin', note: 'pairs naturally with charred cauliflower', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted pumpkin seeds or almonds', note: 'crunch over roasted florets', allergens: [] }
      ]
    },
    cuisineBridges: {
      italian: ['garlic', 'chili flakes', 'lemon zest', 'olive oil'],
      asian: ['ginger', 'rice vinegar', 'garlic', 'scallions'],
      mediterranean: ['za\'atar', 'sumac', 'lemon', 'garlic']
    }
  },
  {
    id: 'tofu_tempeh',
    aliases: ['tofu', 'tempeh', 'edamame', 'seitan'],
    roles: {
      umami: [
        { item: 'mushroom oyster sauce or dried shiitake broth', note: 'rich vegetarian glaze body', allergens: [] },
        { item: 'dark soy sauce or tamari', note: 'deep mahogany color and savory punch', allergens: ['soy'] }
      ],
      acid: [
        { item: 'chinese black vinegar or rice vinegar', note: 'sharp complex tang in stir-fry glazes', allergens: [] },
        { item: 'fresh lime juice', note: 'brightens crispy pan-fried tofu', allergens: [] }
      ],
      herb_spice: [
        { item: 'fresh grated ginger, garlic, and white pepper', note: 'aromatic backbone for crisp tofu', allergens: [] },
        { item: 'sichuan peppercorn or chili flakes', note: 'electric contrast against mild soy protein', allergens: [] }
      ],
      texture_finish: [
        { item: 'thin cornstarch dusting before searing', note: 'creates a shatteringly crisp sauce-grabbing crust', allergens: [] },
        { item: 'scallion greens and chili oil', note: 'vibrant fresh finish', allergens: [] }
      ]
    },
    cuisineBridges: {
      asian: ['ginger', 'scallion', 'black vinegar', 'garlic'],
      indian: ['garam masala', 'turmeric', 'cumin', 'cilantro']
    }
  },
  {
    id: 'rice_grains',
    aliases: ['rice', 'risotto', 'quinoa', 'farro', 'barley', 'couscous', 'polenta', 'grits'],
    roles: {
      umami: [
        { item: 'toasting dry grains in oil/fat 2 min before liquid', note: 'unlocks nutty aroma and keeps grains distinct', allergens: [] },
        { item: 'cooking in seasoned stock + bay leaf instead of plain water', note: 'seasons every grain from the inside out', allergens: [] }
      ],
      acid: [
        { item: 'citrus zest or splash of dry white wine', note: 'brightens creamy risotto, polenta, or grain bowls', allergens: [] }
      ],
      herb_spice: [
        { item: 'toasted cardamom pod, cumin, or thyme sprig in cooking liquid', note: 'subtle fragrant infusion throughout', allergens: [] }
      ],
      texture_finish: [
        { item: 'toasted seeds, crispy shallots, or herb drizzle', note: 'breaks up soft grain texture', allergens: [] }
      ]
    },
    cuisineBridges: {
      italian: ['white wine', 'shallot', 'thyme', 'black pepper'],
      middle_eastern: ['cardamom', 'cinnamon', 'cumin', 'parsley'],
      mexican: ['charred tomato', 'garlic', 'cumin', 'lime']
    }
  },
  {
    id: 'eggs',
    aliases: ['egg', 'eggs', 'omelette', 'omelet', 'frittata', 'shakshuka', 'scrambled eggs', 'quiche'],
    roles: {
      umami: [
        { item: 'aged cheese or sautéed mushrooms', note: 'savory richness against silky custard texture', allergens: [] }
      ],
      acid: [
        { item: 'pickled jalapeños or hot sauce dash', note: 'cuts rich yolk fat cleanly', allergens: [] },
        { item: 'crème fraîche or lemon-dressed herbs', note: 'bright contrast on warm frittatas', allergens: ['milk'] }
      ],
      herb_spice: [
        { item: 'fresh chives, tarragon, and dill (fines herbes)', note: 'classic culinary-school aromatic finish for eggs', allergens: [] },
        { item: 'smoked paprika and cumin (for shakshuka)', note: 'warmth in spiced tomato bases', allergens: [] }
      ],
      texture_finish: [
        { item: 'chili crisp or toasted za\'atar', note: 'crunchy spiced oil finish on soft eggs', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['chives', 'tarragon', 'shallot', 'black pepper'],
      middle_eastern: ['za\'atar', 'cumin', 'coriander', 'parsley']
    }
  },
  {
    id: 'squash_carrot',
    aliases: ['carrot', 'carrots', 'butternut squash', 'pumpkin', 'acorn squash', 'parsnip', 'beets'],
    roles: {
      umami: [
        { item: 'white miso glaze', note: 'balances natural root-vegetable sweetness with savory depth', allergens: ['soy'] },
        { item: 'browned butter (beurre noisette)', note: 'toasted hazelnut aroma pairs magically with squash and carrots', allergens: ['milk'] }
      ],
      acid: [
        { item: 'apple cider vinegar or pomegranate molasses', note: 'cuts earthy sweetness immediately', allergens: [] },
        { item: 'orange zest and lemon juice', note: 'bright floral lift for pureed soups and roasts', allergens: [] }
      ],
      herb_spice: [
        { item: 'toasted cumin, coriander, and ginger', note: 'warm spice bridge for roasted roots and soups', allergens: [] },
        { item: 'fresh sage and nutmeg', note: 'classic autumn pairing for squash', allergens: [] }
      ],
      texture_finish: [
        { item: 'spiced toasted pepitas (pumpkin seeds)', note: 'crisp nutty contrast on velvety soups', allergens: [] }
      ]
    },
    cuisineBridges: {
      french: ['sage', 'thyme', 'nutmeg', 'shallot'],
      moroccan: ['cumin', 'coriander', 'cinnamon', 'harissa']
    }
  }
]);
