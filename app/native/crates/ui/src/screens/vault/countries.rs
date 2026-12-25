//! What a country is called, by its two letters: the names CLDR has in English, as today's app shows them.

const NAMES: &str = "\
    ACAscension Island;ADAndorra;AEUnited Arab Emirates;AFAfghanistan;AGAntigua & Barbuda;AIAnguilla;ALAlbania;\
    AMArmenia;ANCuraçao;AOAngola;AQAntarctica;ARArgentina;ASAmerican Samoa;ATAustria;AUAustralia;AWAruba;\
    AXÅland Islands;AZAzerbaijan;BABosnia & Herzegovina;BBBarbados;BDBangladesh;BEBelgium;BFBurkina Faso;\
    BGBulgaria;BHBahrain;BIBurundi;BJBenin;BLSt. Barthélemy;BMBermuda;BNBrunei;BOBolivia;\
    BQCaribbean Netherlands;BRBrazil;BSBahamas;BTBhutan;BUMyanmar (Burma);BVBouvet Island;BWBotswana;BYBelarus;\
    BZBelize;CACanada;CCCocos (Keeling) Islands;CDCongo - Kinshasa;CFCentral African Republic;\
    CGCongo - Brazzaville;CHSwitzerland;CICôte d’Ivoire;CKCook Islands;CLChile;CMCameroon;CNChina;COColombia;\
    CPClipperton Island;CQSark;CRCosta Rica;CSSerbia;CUCuba;CVCape Verde;CWCuraçao;CXChristmas Island;CYCyprus;\
    CZCzechia;DDGermany;DEGermany;DGDiego Garcia;DJDjibouti;DKDenmark;DMDominica;DODominican Republic;DYBenin;\
    DZAlgeria;EACeuta & Melilla;ECEcuador;EEEstonia;EGEgypt;EHWestern Sahara;EREritrea;ESSpain;ETEthiopia;\
    EUEuropean Union;EZEurozone;FIFinland;FJFiji;FKFalkland Islands;FMMicronesia;FOFaroe Islands;FRFrance;\
    FXFrance;GAGabon;GBUnited Kingdom;GDGrenada;GEGeorgia;GFFrench Guiana;GGGuernsey;GHGhana;GIGibraltar;\
    GLGreenland;GMGambia;GNGuinea;GPGuadeloupe;GQEquatorial Guinea;GRGreece;\
    GSSouth Georgia & South Sandwich Islands;GTGuatemala;GUGuam;GWGuinea-Bissau;GYGuyana;HKHong Kong SAR China;\
    HMHeard & McDonald Islands;HNHonduras;HRCroatia;HTHaiti;HUHungary;HVBurkina Faso;ICCanary Islands;\
    IDIndonesia;IEIreland;ILIsrael;IMIsle of Man;INIndia;IOBritish Indian Ocean Territory;IQIraq;IRIran;\
    ISIceland;ITItaly;JEJersey;JMJamaica;JOJordan;JPJapan;KEKenya;KGKyrgyzstan;KHCambodia;KIKiribati;KMComoros;\
    KNSt. Kitts & Nevis;KPNorth Korea;KRSouth Korea;KWKuwait;KYCayman Islands;KZKazakhstan;LALaos;LBLebanon;\
    LCSt. Lucia;LILiechtenstein;LKSri Lanka;LRLiberia;LSLesotho;LTLithuania;LULuxembourg;LVLatvia;LYLibya;\
    MAMorocco;MCMonaco;MDMoldova;MEMontenegro;MFSt. Martin;MGMadagascar;MHMarshall Islands;MKNorth Macedonia;\
    MLMali;MMMyanmar (Burma);MNMongolia;MOMacao SAR China;MPNorthern Mariana Islands;MQMartinique;MRMauritania;\
    MSMontserrat;MTMalta;MUMauritius;MVMaldives;MWMalawi;MXMexico;MYMalaysia;MZMozambique;NANamibia;\
    NCNew Caledonia;NENiger;NFNorfolk Island;NGNigeria;NHVanuatu;NINicaragua;NLNetherlands;NONorway;NPNepal;\
    NRNauru;NUNiue;NZNew Zealand;OMOman;PAPanama;PEPeru;PFFrench Polynesia;PGPapua New Guinea;PHPhilippines;\
    PKPakistan;PLPoland;PMSt. Pierre & Miquelon;PNPitcairn Islands;PRPuerto Rico;PSPalestinian Territories;\
    PTPortugal;PWPalau;PYParaguay;QAQatar;QOOutlying Oceania;RERéunion;RHZimbabwe;RORomania;RSSerbia;RURussia;\
    RWRwanda;SASaudi Arabia;SBSolomon Islands;SCSeychelles;SDSudan;SESweden;SGSingapore;SHSt. Helena;SISlovenia;\
    SJSvalbard & Jan Mayen;SKSlovakia;SLSierra Leone;SMSan Marino;SNSenegal;SOSomalia;SRSuriname;SSSouth Sudan;\
    STSão Tomé & Príncipe;SURussia;SVEl Salvador;SXSint Maarten;SYSyria;SZEswatini;TATristan da Cunha;\
    TCTurks & Caicos Islands;TDChad;TFFrench Southern Territories;TGTogo;THThailand;TJTajikistan;TKTokelau;\
    TLTimor-Leste;TMTurkmenistan;TNTunisia;TOTonga;TPTimor-Leste;TRTürkiye;TTTrinidad & Tobago;TVTuvalu;\
    TWTaiwan;TZTanzania;UAUkraine;UGUganda;UKUnited Kingdom;UMU.S. Outlying Islands;UNUnited Nations;\
    USUnited States;UYUruguay;UZUzbekistan;VAVatican City;VCSt. Vincent & Grenadines;VDVietnam;VEVenezuela;\
    VGBritish Virgin Islands;VIU.S. Virgin Islands;VNVietnam;VUVanuatu;WFWallis & Futuna;WSSamoa;XKKosovo;\
    YDYemen;YEYemen;YTMayotte;YUSerbia;ZASouth Africa;ZMZambia;ZRCongo - Kinshasa;ZWZimbabwe;\
";

/// The code itself, when it names none.
pub fn name(code: &str) -> &str {
    let found = |one: &&str| one.get(..2).is_some_and(|two| two.eq_ignore_ascii_case(code));
    NAMES.split(';').find(found).map_or(code, |one| &one[2..])
}

#[test]
fn a_code_is_a_name_and_an_unknown_one_stays() {
    assert_eq!((name("DE"), name("us")), ("Germany", "United States"));
    assert_eq!((name("CI"), name("ZW")), ("Côte d’Ivoire", "Zimbabwe"));
    assert_eq!((name("Q1"), name("")), ("Q1", ""));
}
